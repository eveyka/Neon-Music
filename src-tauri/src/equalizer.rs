/*!
 * Ten-band graphic equaliser.
 *
 * A cascade of peaking biquads between the decoder and the deck. This is only possible at all
 * because the Rust engine owns the samples: the IFrame player never exposes them, and the
 * `<audio>` path would need a second implementation in Web Audio.
 *
 * The settings are process-global rather than per-source. Two decks are live during a crossfade
 * and both have to sound the same, and a slider has to move the track *playing*, not the next
 * one — so a source reads shared state rather than capturing gains when it was built.
 */

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use rodio::{ChannelCount, SampleRate, Source};

/// ISO octave centres. The familiar ten sliders.
pub(crate) const BAND_HZ: [f32; 10] =
    [31.0, 62.0, 125.0, 250.0, 500.0, 1_000.0, 2_000.0, 4_000.0, 8_000.0, 16_000.0];
pub(crate) const BAND_COUNT: usize = BAND_HZ.len();

/**
 * Q for one-octave bands: `1 / (2 * sinh(ln2 / 2 * bandwidth))` with bandwidth 1.
 *
 * Wider (lower Q) and neighbouring sliders fight each other, so moving one visibly changes two;
 * narrower and a boost is a whistle rather than a tone control.
 */
const BAND_Q: f32 = 1.414_213_6;

/// Gains beyond this are not tone control any more, and the preamp cannot buy back the headroom.
const MAX_GAIN_DB: f32 = 12.0;

/**
 * Below this magnitude a sample is closer to silence than to signal — and closer to a
 * denormal than either.
 *
 * A recursive filter fed quiet audio rings its history down toward zero exponentially, which
 * means it eventually crosses into subnormal range and can sit there for a long stretch of a
 * fade-out or a quiet intro. x86 FPUs drop to a microcode path for subnormals that can cost an
 * order of magnitude more than a normal float op — on the real-time mixing thread, ten bands
 * deep, that is a stall a listener can hear as a stutter. Flushing below this floor costs
 * nothing audible and keeps every filter on the fast path.
 */
const DENORMAL_FLOOR: f32 = 1e-15;

/// Ceiling where soft-knee peak limiting stops, leaving headroom before OS/AAudio hard clipping.
const LIMITER_CEILING: f32 = 0.985;
/// Knee start when EQ processing is active: transparent below 0.88, smooth tanh saturation above.
const EQ_LIMITER_KNEE: f32 = 0.88;

/// Leaves normal signal untouched and smoothly rounds peaks before they hit digital 0 dBFS.
#[inline]
fn soft_limit(value: f32, knee: f32) -> f32 {
    if !value.is_finite() {
        return 0.0;
    }
    let abs = value.abs();
    if abs <= knee {
        return value;
    }
    let headroom = (LIMITER_CEILING - knee).max(f32::EPSILON);
    let excess = (abs - knee) / headroom;
    let shaped = knee + headroom * excess.tanh();
    value.signum() * shaped.min(LIMITER_CEILING)
}

#[inline]
fn flush_denormal(value: f32) -> f32 {
    if value.abs() < DENORMAL_FLOOR {
        0.0
    } else {
        value
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) struct EqualizerValues {
    pub(crate) preamp_db: f32,
    pub(crate) bands_db: [f32; BAND_COUNT],
}

impl EqualizerValues {
    pub(crate) const FLAT: Self = Self { preamp_db: 0.0, bands_db: [0.0; BAND_COUNT] };

    /// Nothing to do — the filters are bypassed entirely rather than run at unity.
    fn is_flat(&self) -> bool {
        self.preamp_db == 0.0 && self.bands_db.iter().all(|gain| *gain == 0.0)
    }

    fn clamped(mut self) -> Self {
        let clamp_db = |value: f32| {
            if value.is_finite() {
                value.clamp(-MAX_GAIN_DB, MAX_GAIN_DB)
            } else {
                0.0
            }
        };
        self.preamp_db = clamp_db(self.preamp_db);
        for gain in &mut self.bands_db {
            *gain = clamp_db(*gain);
        }
        self
    }
}

struct EqualizerState {
    /**
     * Bumped on every change.
     *
     * A live source checks this per sample — one relaxed atomic load, a few nanoseconds — and
     * only takes the lock when it actually moved. Locking per sample on the mixing thread would
     * put a mutex in the audio path, which is the one place it must not be.
     */
    generation: AtomicU64,
    values: Mutex<EqualizerValues>,
}

static EQUALIZER: EqualizerState = EqualizerState {
    generation: AtomicU64::new(0),
    values: Mutex::new(EqualizerValues::FLAT),
};

pub(crate) fn set_values(values: EqualizerValues) {
    if let Ok(mut guard) = EQUALIZER.values.lock() {
        *guard = values.clamped();
    }
    // Published after the write, so a source that sees the new generation sees the new values.
    EQUALIZER.generation.fetch_add(1, Ordering::Release);
}

pub(crate) fn values() -> EqualizerValues {
    EQUALIZER
        .values
        .lock()
        .map(|guard| *guard)
        .unwrap_or(EqualizerValues::FLAT)
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) struct ReverbValues {
    pub(crate) enabled: bool,
    pub(crate) mix: f32,
    pub(crate) room_size: f32,
    pub(crate) damping: f32,
}

impl ReverbValues {
    pub(crate) const OFF: Self = Self {
        enabled: false,
        mix: 0.0,
        room_size: 0.7,
        damping: 0.45,
    };

    fn is_active(&self) -> bool {
        self.enabled && self.mix > 0.001
    }

    fn clamped(self) -> Self {
        let clamp_range = |v: f32, min: f32, max: f32, fallback: f32| {
            if v.is_finite() { v.clamp(min, max) } else { fallback }
        };
        let mix = clamp_range(self.mix, 0.0, 0.65, 0.0);
        Self {
            enabled: self.enabled && mix > 0.001,
            mix,
            room_size: clamp_range(self.room_size, 0.2, 0.92, 0.7),
            damping: clamp_range(self.damping, 0.1, 0.9, 0.45),
        }
    }
}

struct ReverbState {
    generation: AtomicU64,
    values: Mutex<ReverbValues>,
}

static REVERB: ReverbState = ReverbState {
    generation: AtomicU64::new(0),
    values: Mutex::new(ReverbValues::OFF),
};

pub(crate) fn set_reverb_values(values: ReverbValues) {
    if let Ok(mut guard) = REVERB.values.lock() {
        *guard = values.clamped();
    }
    REVERB.generation.fetch_add(1, Ordering::Release);
}

pub(crate) fn reverb_values() -> ReverbValues {
    REVERB
        .values
        .lock()
        .map(|guard| *guard)
        .unwrap_or(ReverbValues::OFF)
}

const COMB_TUNINGS_44K: [usize; 4] = [1116, 1188, 1277, 1356];
const ALLPASS_TUNINGS_44K: [usize; 2] = [556, 441];
const STEREO_SPREAD_44K: usize = 23;
const ALLPASS_FEEDBACK: f32 = 0.5;

struct CombFilter {
    buffer: Vec<f32>,
    index: usize,
    filter_store: f32,
}

impl CombFilter {
    fn new(size: usize) -> Self {
        Self {
            buffer: vec![0.0; size.max(1)],
            index: 0,
            filter_store: 0.0,
        }
    }

    #[inline]
    fn process(&mut self, input: f32, feedback: f32, damp1: f32, damp2: f32) -> f32 {
        let output = self.buffer[self.index];
        self.filter_store = flush_denormal(output * damp2 + self.filter_store * damp1);
        self.buffer[self.index] = flush_denormal(input + self.filter_store * feedback);
        self.index += 1;
        if self.index >= self.buffer.len() {
            self.index = 0;
        }
        output
    }

    fn reset(&mut self) {
        self.buffer.fill(0.0);
        self.index = 0;
        self.filter_store = 0.0;
    }
}

struct AllPassFilter {
    buffer: Vec<f32>,
    index: usize,
}

impl AllPassFilter {
    fn new(size: usize) -> Self {
        Self {
            buffer: vec![0.0; size.max(1)],
            index: 0,
        }
    }

    #[inline]
    fn process(&mut self, input: f32) -> f32 {
        let buf_out = self.buffer[self.index];
        let output = buf_out - input;
        self.buffer[self.index] = flush_denormal(input + buf_out * ALLPASS_FEEDBACK);
        self.index += 1;
        if self.index >= self.buffer.len() {
            self.index = 0;
        }
        output
    }

    fn reset(&mut self) {
        self.buffer.fill(0.0);
        self.index = 0;
    }
}

struct ChannelReverb {
    combs: [CombFilter; 4],
    allpasses: [AllPassFilter; 2],
}

impl ChannelReverb {
    fn new(sample_rate: f32, stereo_offset: bool) -> Self {
        let scale = (sample_rate / 44_100.0).clamp(0.15, 4.0);
        let spread = if stereo_offset { STEREO_SPREAD_44K } else { 0 };
        let scaled = |base: usize| (((base + spread) as f32) * scale).round().max(1.0) as usize;
        Self {
            combs: [
                CombFilter::new(scaled(COMB_TUNINGS_44K[0])),
                CombFilter::new(scaled(COMB_TUNINGS_44K[1])),
                CombFilter::new(scaled(COMB_TUNINGS_44K[2])),
                CombFilter::new(scaled(COMB_TUNINGS_44K[3])),
            ],
            allpasses: [
                AllPassFilter::new(scaled(ALLPASS_TUNINGS_44K[0])),
                AllPassFilter::new(scaled(ALLPASS_TUNINGS_44K[1])),
            ],
        }
    }

    #[inline]
    fn process(&mut self, input: f32, feedback: f32, damp1: f32, damp2: f32) -> f32 {
        // Scaled input keeps 4 parallel combs from saturating even with large room size.
        let fed = input * 0.18;
        let mut acc = 0.0;
        for comb in &mut self.combs {
            acc += comb.process(fed, feedback, damp1, damp2);
        }
        for allpass in &mut self.allpasses {
            acc = allpass.process(acc);
        }
        flush_denormal(acc)
    }

    fn reset(&mut self) {
        for comb in &mut self.combs {
            comb.reset();
        }
        for allpass in &mut self.allpasses {
            allpass.reset();
        }
    }
}

/**
 * One peaking filter, direct form I.
 *
 * The coefficients are the RBJ cookbook's peaking EQ. Direct form I rather than II because it
 * holds its state in the input and output history, which stays well behaved when the
 * coefficients change under it — and here they change every time a slider moves, mid-note.
 */
#[derive(Clone, Copy)]
struct Biquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    x1: f32,
    x2: f32,
    y1: f32,
    y2: f32,
}

impl Biquad {
    const PASSTHROUGH: Self = Self {
        b0: 1.0,
        b1: 0.0,
        b2: 0.0,
        a1: 0.0,
        a2: 0.0,
        x1: 0.0,
        x2: 0.0,
        y1: 0.0,
        y2: 0.0,
    };

    fn peaking(frequency: f32, sample_rate: f32, gain_db: f32) -> Self {
        // Above Nyquist (or with non-finite/invalid parameters) coefficients go to nonsense.
        if !sample_rate.is_finite()
            || sample_rate <= 0.0
            || !frequency.is_finite()
            || frequency <= 0.0
            || !gain_db.is_finite()
            || gain_db == 0.0
            || frequency >= sample_rate / 2.0
        {
            return Self::PASSTHROUGH;
        }

        let amplitude = 10f32.powf(gain_db / 40.0);
        let omega = std::f32::consts::TAU * frequency / sample_rate;
        let (sin, cos) = omega.sin_cos();
        let alpha = sin / (2.0 * BAND_Q);

        let a0 = 1.0 + alpha / amplitude;
        Self {
            b0: (1.0 + alpha * amplitude) / a0,
            b1: (-2.0 * cos) / a0,
            b2: (1.0 - alpha * amplitude) / a0,
            a1: (-2.0 * cos) / a0,
            a2: (1.0 - alpha / amplitude) / a0,
            // History is deliberately preserved by the caller; only the coefficients are new.
            ..Self::PASSTHROUGH
        }
    }

    #[inline]
    fn process(&mut self, input: f32) -> f32 {
        let output = self.b0 * input + self.b1 * self.x1 + self.b2 * self.x2
            - self.a1 * self.y1
            - self.a2 * self.y2;
        self.x2 = self.x1;
        self.x1 = input;
        self.y2 = self.y1;
        // The returned value feeds the next band's `input` in the cascade — flushing only the
        // stored state and handing back the raw one would carry the denormal straight into the
        // next filter's arithmetic instead of stopping it here.
        self.y1 = flush_denormal(output);
        self.y1
    }

    /// Swaps in new coefficients without disturbing the sample history, so a slider moved during
    /// a note retunes the filter rather than restarting it with a click.
    fn retune(&mut self, next: Self) {
        self.b0 = next.b0;
        self.b1 = next.b1;
        self.b2 = next.b2;
        self.a1 = next.a1;
        self.a2 = next.a2;
    }

    fn reset_state(&mut self) {
        self.x1 = 0.0;
        self.x2 = 0.0;
        self.y1 = 0.0;
        self.y2 = 0.0;
    }
}

/// Wraps a decoded stream in the equaliser. Cheap when flat: the filters are skipped entirely.
pub(crate) struct EqualizedSource<S> {
    inner: S,
    sample_rate: f32,
    /// Per channel, because a biquad's history is per signal — sharing one across an interleaved
    /// stream filters left against right and produces a mess.
    filters: Vec<[Biquad; BAND_COUNT]>,
    reverb_channels: Vec<ChannelReverb>,
    reverb_enabled: bool,
    reverb_mix: f32,
    reverb_feedback: f32,
    reverb_damp1: f32,
    reverb_damp2: f32,
    reverb_generation: u64,
    channel_index: usize,
    preamp: f32,
    bypass: bool,
    generation: u64,
}

impl<S: Source> EqualizedSource<S> {
    pub(crate) fn new(inner: S) -> Self {
        let channels = inner.channels().get() as usize;
        let sample_rate = inner.sample_rate().get() as f32;
        let mut source = Self {
            inner,
            sample_rate,
            filters: vec![[Biquad::PASSTHROUGH; BAND_COUNT]; channels.max(1)],
            // Allocated lazily only when reverb is first turned on (zero cost when off).
            reverb_channels: Vec::new(),
            reverb_enabled: false,
            reverb_mix: 0.0,
            reverb_feedback: 0.7,
            reverb_damp1: 0.45,
            reverb_damp2: 0.55,
            reverb_generation: u64::MAX,
            channel_index: 0,
            preamp: 1.0,
            bypass: true,
            // Not the live generation: starting one behind forces the first sample to load
            // whatever the user already had set before this track began.
            generation: u64::MAX,
        };
        source.reload();
        source.reload_reverb();
        source
    }

    fn reload_reverb(&mut self) {
        self.reverb_generation = REVERB.generation.load(Ordering::Acquire);
        let rv = reverb_values();
        let was_enabled = self.reverb_enabled;
        self.reverb_enabled = rv.is_active();
        self.reverb_mix = rv.mix;
        // Freeverb-style feedback & damping mapping (kept safely < 0.96 so energy decays cleanly).
        self.reverb_feedback = rv.room_size.clamp(0.2, 0.92);
        self.reverb_damp1 = rv.damping.clamp(0.1, 0.9);
        self.reverb_damp2 = 1.0 - self.reverb_damp1;

        if !self.reverb_enabled {
            if was_enabled {
                for ch in &mut self.reverb_channels {
                    ch.reset();
                }
            }
            return;
        }

        if self.reverb_channels.is_empty() {
            let count = self.filters.len();
            self.reverb_channels = (0..count)
                .map(|ch| ChannelReverb::new(self.sample_rate, ch % 2 == 1))
                .collect();
        } else if !was_enabled {
            for ch in &mut self.reverb_channels {
                ch.reset();
            }
        }
    }

    fn reload(&mut self) {
        self.generation = EQUALIZER.generation.load(Ordering::Acquire);
        let values = values();
        let was_bypass = self.bypass;
        self.bypass = values.is_flat();
        if self.bypass {
            if !was_bypass {
                for channel in &mut self.filters {
                    for filter in channel.iter_mut() {
                        filter.reset_state();
                    }
                }
            }
            return;
        }

        self.preamp = 10f32.powf(values.preamp_db / 20.0);
        for channel in &mut self.filters {
            for (band, filter) in channel.iter_mut().enumerate() {
                if was_bypass {
                    filter.reset_state();
                }
                filter.retune(Biquad::peaking(BAND_HZ[band], self.sample_rate, values.bands_db[band]));
            }
        }
    }
}

impl<S: Source> Iterator for EqualizedSource<S> {
    type Item = f32;

    #[inline]
    fn next(&mut self) -> Option<f32> {
        let sample = self.inner.next()?;

        if self.generation != EQUALIZER.generation.load(Ordering::Acquire) {
            self.reload();
        }
        if self.reverb_generation != REVERB.generation.load(Ordering::Acquire) {
            self.reload_reverb();
        }
        // Advance channel phase even while bypassed so toggling EQ/reverb mid-track stays aligned.
        let channel = self.channel_index;
        self.channel_index = (self.channel_index + 1) % self.filters.len();
        if self.bypass && !self.reverb_enabled {
            // Flat EQ with reverb off stays bit-exact up to the overshoot safety ceiling.
            return Some(soft_limit(sample, LIMITER_CEILING));
        }

        let mut output = if self.bypass {
            sample
        } else {
            let mut eq = sample * self.preamp;
            for filter in &mut self.filters[channel] {
                eq = filter.process(eq);
            }
            eq
        };

        if self.reverb_enabled && self.reverb_mix > 0.001 && channel < self.reverb_channels.len() {
            let wet = self.reverb_channels[channel].process(
                output,
                self.reverb_feedback,
                self.reverb_damp1,
                self.reverb_damp2,
            );
            let mix = self.reverb_mix;
            output = flush_denormal(output * (1.0 - mix * 0.45) + wet * mix);
        }

        Some(soft_limit(output, EQ_LIMITER_KNEE))
    }

    #[inline]
    fn size_hint(&self) -> (usize, Option<usize>) {
        self.inner.size_hint()
    }
}

impl<S: Source> Source for EqualizedSource<S> {
    #[inline]
    fn current_span_len(&self) -> Option<usize> {
        self.inner.current_span_len()
    }

    #[inline]
    fn channels(&self) -> ChannelCount {
        self.inner.channels()
    }

    #[inline]
    fn sample_rate(&self) -> SampleRate {
        self.inner.sample_rate()
    }

    #[inline]
    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }

    fn try_seek(&mut self, position: Duration) -> Result<(), rodio::source::SeekError> {
        self.inner.try_seek(position)?;
        /*
         * The filter history describes audio from before the jump. Carrying it across is a
         * transient built from samples that are no longer adjacent — a thump on every seek.
         */
        for channel in &mut self.filters {
            for filter in channel.iter_mut() {
                filter.x1 = 0.0;
                filter.x2 = 0.0;
                filter.y1 = 0.0;
                filter.y2 = 0.0;
            }
        }
        for ch in &mut self.reverb_channels {
            ch.reset();
        }
        self.channel_index = 0;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        flush_denormal, soft_limit, Biquad, EqualizerValues, BAND_COUNT, BAND_HZ, EQ_LIMITER_KNEE,
        LIMITER_CEILING, MAX_GAIN_DB,
    };

    /// A value below the floor lands on exact zero; an audible one passes through untouched,
    /// regardless of sign.
    #[test]
    fn denormals_are_flushed_to_exact_zero() {
        assert_eq!(flush_denormal(1e-20), 0.0, "well below the floor must flush");
        assert_eq!(flush_denormal(f32::MIN_POSITIVE / 2.0), 0.0, "an actual subnormal must flush");
        assert_eq!(flush_denormal(-1e-20), 0.0, "flushing must not care about sign");
        assert_eq!(flush_denormal(0.5), 0.5, "an audible value must pass through unchanged");
        assert_eq!(flush_denormal(-0.5), -0.5);
    }

    /// A filter fed silence after a transient must ring its state down to exact zero rather
    /// than lingering as a denormal — see `flush_denormal`.
    #[test]
    fn a_filter_settles_to_exact_zero_instead_of_ringing_forever() {
        let mut filter = Biquad::peaking(1_000.0, 48_000.0, 12.0);
        filter.process(1.0);
        for _ in 0..10_000 {
            filter.process(0.0);
        }
        assert_eq!(filter.y1, 0.0);
        assert_eq!(filter.y2, 0.0);
    }

    /// Runs a sine through a filter and returns its amplitude once the state has settled.
    fn response_at(mut filter: Biquad, frequency: f32, sample_rate: f32) -> f32 {
        let step = std::f32::consts::TAU * frequency / sample_rate;
        // Long enough for the transient to decay before anything is measured.
        for n in 0..4_000 {
            filter.process((n as f32 * step).sin());
        }
        let mut peak = 0.0f32;
        for n in 4_000..8_000 {
            peak = peak.max(filter.process((n as f32 * step).sin()).abs());
        }
        peak
    }

    /**
     * A band boosts its own centre and leaves the far end of the spectrum alone.
     *
     * The arithmetic is easy to get subtly wrong — a swapped sign or a missed `a0` division
     * produces a filter that still runs and still makes sound, just the wrong sound, which is
     * exactly the kind of bug that survives to a release.
     */
    #[test]
    fn a_band_boosts_its_own_centre_and_leaves_the_rest_alone() {
        let sample_rate = 48_000.0;
        let boosted = Biquad::peaking(1_000.0, sample_rate, 12.0);

        let at_centre = response_at(boosted, 1_000.0, sample_rate);
        // +12 dB is a gain of about 4. Generous bounds: this is checking the shape, not the ripple.
        assert!(
            at_centre > 3.5 && at_centre < 4.5,
            "+12 dB at the centre should be roughly 4x, got {at_centre}",
        );

        let far_below = response_at(boosted, 60.0, sample_rate);
        let far_above = response_at(boosted, 16_000.0, sample_rate);
        assert!(far_below < 1.2, "a 1 kHz band must not lift 60 Hz: {far_below}");
        assert!(far_above < 1.2, "a 1 kHz band must not lift 16 kHz: {far_above}");

        // A cut is the same filter with the gain the other way.
        let cut = response_at(Biquad::peaking(1_000.0, sample_rate, -12.0), 1_000.0, sample_rate);
        assert!(cut > 0.2 && cut < 0.3, "-12 dB should be roughly a quarter, got {cut}");
    }

    /// Zero gain must be exactly transparent, and a band above Nyquist must not produce garbage.
    #[test]
    fn nothing_to_do_means_nothing_is_done() {
        let flat = Biquad::peaking(1_000.0, 48_000.0, 0.0);
        assert_eq!(flat.b0, 1.0);
        assert_eq!(flat.b1, 0.0);
        assert_eq!(flat.a1, 0.0);

        // 16 kHz has no meaning at an 8 kHz sample rate; the coefficients would be nonsense.
        let above_nyquist = Biquad::peaking(16_000.0, 8_000.0, 12.0);
        assert_eq!(above_nyquist.b0, 1.0);
        let passed = response_at(above_nyquist, 1_000.0, 8_000.0);
        assert!((passed - 1.0).abs() < 0.01, "a disabled band is unity gain, got {passed}");
    }

    #[test]
    fn gains_are_clamped_and_flat_is_recognised() {
        assert!(EqualizerValues::FLAT.is_flat());
        assert_eq!(BAND_HZ.len(), BAND_COUNT);

        let mut shouted = EqualizerValues::FLAT;
        shouted.preamp_db = 99.0;
        shouted.bands_db[3] = -99.0;
        let clamped = shouted.clamped();
        assert_eq!(clamped.preamp_db, MAX_GAIN_DB);
        assert_eq!(clamped.bands_db[3], -MAX_GAIN_DB);
        assert!(!clamped.is_flat(), "a clamped setting is still a setting");

        // The preamp alone counts: a pure volume trim must not be optimised away as "flat".
        let mut trimmed = EqualizerValues::FLAT;
        trimmed.preamp_db = -3.0;
        assert!(!trimmed.is_flat());
    }

    #[test]
    fn soft_limiter_protects_headroom_without_coloring_normal_audio() {
        assert_eq!(soft_limit(0.5, EQ_LIMITER_KNEE), 0.5);
        assert_eq!(soft_limit(-0.85, EQ_LIMITER_KNEE), -0.85);
        assert_eq!(soft_limit(0.95, LIMITER_CEILING), 0.95);
        assert!(soft_limit(3.2, EQ_LIMITER_KNEE) < 1.0);
        assert!(soft_limit(-3.2, EQ_LIMITER_KNEE) > -1.0);
        assert_eq!(soft_limit(f32::NAN, EQ_LIMITER_KNEE), 0.0);
    }

    #[test]
    fn equalized_source_reverb_stays_bounded_and_finite_for_mono_and_stereo() {
        use super::{set_reverb_values, ChannelReverb, EqualizedSource, ReverbValues};
        use std::num::NonZero;

        struct ImpulseSource {
            channels: NonZero<u16>,
            sample_rate: NonZero<u32>,
            remaining: usize,
            total: usize,
        }
        impl Iterator for ImpulseSource {
            type Item = f32;
            fn next(&mut self) -> Option<f32> {
                if self.remaining == 0 {
                    return None;
                }
                let idx = self.total - self.remaining;
                self.remaining -= 1;
                Some(if idx < self.channels.get() as usize { 0.9 } else { 0.0 })
            }
        }
        impl rodio::Source for ImpulseSource {
            fn current_span_len(&self) -> Option<usize> {
                Some(self.remaining)
            }
            fn channels(&self) -> rodio::ChannelCount {
                self.channels
            }
            fn sample_rate(&self) -> rodio::SampleRate {
                self.sample_rate
            }
            fn total_duration(&self) -> Option<std::time::Duration> {
                None
            }
        }

        // Direct stereo/mono reverb tail test (isolated from global state races across parallel tests).
        for ch_count in [1usize, 2usize] {
            let mut revs: Vec<ChannelReverb> = (0..ch_count)
                .map(|i| ChannelReverb::new(48_000.0, i % 2 == 1))
                .collect();
            let mut tail_energy = 0.0f32;
            for n in 0..(4_000 * ch_count) {
                let x = if n < ch_count { 0.9 } else { 0.0 };
                let y = revs[n % ch_count].process(x, 0.78, 0.45, 0.55);
                assert!(y.is_finite());
                assert!(y.abs() < 4.0);
                if n > 1_000 * ch_count {
                    tail_energy += y * y;
                }
            }
            assert!(tail_energy > 0.0, "reverb must produce a non-zero decaying tail");
        }

        // Verify EqualizedSource bounds output within LIMITER_CEILING with reverb enabled vs off.
        set_reverb_values(ReverbValues::OFF);
        let src_off = ImpulseSource {
            channels: NonZero::new(2).unwrap(),
            sample_rate: NonZero::new(48_000).unwrap(),
            remaining: 512,
            total: 512,
        };
        let off_samples: Vec<f32> = EqualizedSource::new(src_off).collect();
        assert!(off_samples.iter().all(|s| s.is_finite() && s.abs() <= LIMITER_CEILING));

        set_reverb_values(ReverbValues {
            enabled: true,
            mix: 0.45,
            room_size: 0.85,
            damping: 0.4,
        });
        let src_on = ImpulseSource {
            channels: NonZero::new(2).unwrap(),
            sample_rate: NonZero::new(48_000).unwrap(),
            remaining: 4096,
            total: 4096,
        };
        let on_samples: Vec<f32> = EqualizedSource::new(src_on).collect();
        assert!(on_samples.iter().all(|s| s.is_finite() && s.abs() <= LIMITER_CEILING));
        set_reverb_values(ReverbValues::OFF);
    }
}
