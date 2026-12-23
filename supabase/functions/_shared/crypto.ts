/**
 * Cryptographic helpers using the standard Web Crypto API.
 * - CSPRNG session token & challenge secret generation (256-bit entropy)
 * - Human-friendly verification code generation (CFG-XXXX-XXXX)
 * - SHA-256 hashing so plaintext secrets are never stored in PostgreSQL
 * - Constant-time string comparison to reduce timing leaks
 */

export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // Excludes ambiguous 0/O/1/I

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function generateSessionToken(): string {
  const bytes = new Uint8Array(32); // 256 bits of entropy
  crypto.getRandomValues(bytes);
  return `cfg_${bytesToHex(bytes)}`;
}

export function generateChallengeSecret(): string {
  const bytes = new Uint8Array(32); // 256 bits of entropy
  crypto.getRandomValues(bytes);
  return `chs_${bytesToHex(bytes)}`;
}

export function generateVerificationCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const chars = Array.from(bytes).map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]);
  return `CFG-${chars.slice(0, 4).join("")}-${chars.slice(4, 8).join("")}`;
}

export async function sha256Hex(input: string): Promise<string> {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return bytesToHex(new Uint8Array(digest));
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
