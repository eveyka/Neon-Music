/**
 * Base64 helpers for binary payloads crossing the Tauri IPC boundary.
 *
 * Lifted verbatim out of tauriFetch, which used to define them privately; they moved here
 * once a second caller needed them. Deliberately byte-oriented rather than string-oriented:
 * `btoa` only accepts Latin-1, so audio and image bytes have to be walked into a binary
 * string first — passing a UTF-8 decoded string instead silently corrupts anything above
 * 0x7F.
 */

const BASE64_CHUNK_SIZE = 8192;

export function toBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  if (bytes.length <= BASE64_CHUNK_SIZE) {
    return btoa(String.fromCharCode(...bytes));
  }
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + BASE64_CHUNK_SIZE, bytes.length));
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(""));
}

export function fromBase64(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0);
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
