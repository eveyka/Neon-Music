/*!
 * Per-process memory for the app's own process tree.
 *
 * The frontend's `memory.sample` reads `performance.memory` and the DOM, so it only ever sees
 * the renderer — and the renderer is not where this app's memory is. A WebView2 app is a tree:
 * a browser process, a GPU process, a renderer per window, and utility processes. Measuring one
 * of them and reporting "flat" is how a climbing number stayed invisible.
 *
 * Commit (`PrivateUsage`) is reported alongside working set because they answer different
 * questions. Working set is how much physical RAM the OS currently lets a process keep, so it
 * drops when anything trims it and says nothing about what the process is holding. Commit is
 * what the process has actually asked for and does not move when pages are evicted.
 */

use serde::Serialize;

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProcessMemory {
    pub pid: u32,
    pub name: String,
    pub working_set_mb: f64,
    pub commit_mb: f64,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MemoryReport {
    pub total_working_set_mb: f64,
    pub total_commit_mb: f64,
    /// Every process in the tree, largest commit first — the first entry is the one to look at.
    pub processes: Vec<ProcessMemory>,
}

fn round(bytes: usize) -> f64 {
    (bytes as f64 / (1024.0 * 1024.0) * 10.0).round() / 10.0
}

#[cfg(target_os = "windows")]
fn filetime_to_u64(ft: windows::Win32::Foundation::FILETIME) -> u64 {
    ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64)
}

#[cfg(target_os = "windows")]
fn system_time_to_filetime_u64(time: std::time::SystemTime) -> u64 {
    // 100-ns intervals between 1601-01-01 (FILETIME epoch) and 1970-01-01 (Unix epoch).
    const EPOCH_DIFF_100NS: u64 = 116_444_736_000_000_000;
    let since_unix = time
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    EPOCH_DIFF_100NS + (since_unix.as_nanos() / 100) as u64
}

#[cfg(target_os = "windows")]
fn collect() -> MemoryReport {
    use std::collections::HashMap;
    use windows::Win32::Foundation::{CloseHandle, FILETIME};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows::Win32::System::Threading::{
        GetCurrentProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    let mut report = MemoryReport::default();
    let own_pid = std::process::id();

    let own_creation_time = unsafe {
        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        GetProcessTimes(
            GetCurrentProcess(),
            &mut creation,
            &mut exit,
            &mut kernel,
            &mut user,
        )
        .ok()
        .map(|()| filetime_to_u64(creation))
    };

    // Capture wall time immediately after snapshotting so a PID recycled later cannot slip in.
    let snapshot = match unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) } {
        Ok(handle) => handle,
        Err(_) => return report,
    };
    let snapshot_max_creation =
        system_time_to_filetime_u64(std::time::SystemTime::now()) + 1_000_000;

    let mut children: HashMap<u32, Vec<(u32, String)>> = HashMap::new();
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };

    if unsafe { Process32FirstW(snapshot, &mut entry) }.is_ok() {
        loop {
            let name = String::from_utf16_lossy(&entry.szExeFile)
                .trim_end_matches('\0')
                .to_string();
            children
                .entry(entry.th32ParentProcessID)
                .or_default()
                .push((entry.th32ProcessID, name));
            if unsafe { Process32NextW(snapshot, &mut entry) }.is_err() {
                break;
            }
        }
    }
    let _ = unsafe { CloseHandle(snapshot) };

    // Breadth-first from our own pid, so utility processes nested under the browser process are
    // counted rather than only the direct children.
    let mut queue = vec![(own_pid, "neno.exe".to_string())];
    let mut seen = std::collections::HashSet::new();

    while let Some((pid, name)) = queue.pop() {
        if !seen.insert(pid) {
            continue;
        }
        if let Some(kids) = children.get(&pid) {
            queue.extend(kids.iter().cloned());
        }

        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) };
        let Ok(handle) = handle else { continue };

        if let Some(min_creation) = own_creation_time {
            let mut creation = FILETIME::default();
            let mut exit = FILETIME::default();
            let mut kernel = FILETIME::default();
            let mut user = FILETIME::default();
            let times_ok = unsafe {
                GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user)
            }
            .is_ok();
            if times_ok {
                let created = filetime_to_u64(creation);
                if (pid != own_pid && created < min_creation) || created > snapshot_max_creation {
                    let _ = unsafe { CloseHandle(handle) };
                    continue;
                }
            }
        }

        let mut counters = PROCESS_MEMORY_COUNTERS_EX::default();
        let ok = unsafe {
            GetProcessMemoryInfo(
                handle,
                &mut counters as *mut _ as *mut PROCESS_MEMORY_COUNTERS,
                std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
            )
        }
        .is_ok();
        let _ = unsafe { CloseHandle(handle) };
        if !ok {
            continue;
        }

        report.processes.push(ProcessMemory {
            pid,
            name,
            working_set_mb: round(counters.WorkingSetSize),
            commit_mb: round(counters.PrivateUsage),
        });
    }

    report.processes.sort_by(|left, right| {
        right
            .commit_mb
            .partial_cmp(&left.commit_mb)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    report.total_working_set_mb =
        (report.processes.iter().map(|p| p.working_set_mb).sum::<f64>() * 10.0).round() / 10.0;
    report.total_commit_mb =
        (report.processes.iter().map(|p| p.commit_mb).sum::<f64>() * 10.0).round() / 10.0;
    report
}

/*
 * ponytail: Windows only. It is the platform the report was built to investigate, and the
 * equivalents elsewhere are a different API each (`proc_pid_rusage` on macOS, `/proc` on
 * Linux). Add one when there is a number there worth chasing.
 */
#[cfg(not(target_os = "windows"))]
fn collect() -> MemoryReport {
    MemoryReport::default()
}

#[tauri::command]
pub fn app_memory_report() -> MemoryReport {
    collect()
}
