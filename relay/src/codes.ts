// SPDX-License-Identifier: AGPL-3.0-or-later
// Close codes crossing the splice (PROTOCOL.md §1.7, §1.8).

/** 1000, 1001 and 4000–4999 pass as they are; everything else reaches the other side as 4008. */
export function crossCode(code: number): number {
  return code === 1000 || code === 1001 || (code >= 4000 && code <= 4999) ? code : 4008;
}

/** A close reason cut to 123 bytes on a UTF-8 boundary. */
export function reasonOf(reason: string): string {
  const bytes = new TextEncoder().encode(reason);
  if (bytes.length <= 123) return reason;
  let end = 123;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.subarray(0, end));
}
