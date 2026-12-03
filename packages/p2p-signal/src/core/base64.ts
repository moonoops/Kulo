// SPDX-License-Identifier: Apache-2.0
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function base64Encode(bytes: Uint8Array): string {
  const pieces: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 16_384) {
    pieces.push(String.fromCharCode(...bytes.subarray(offset, offset + 16_384)));
  }
  return btoa(pieces.join(""));
}

export function base64Decode(text: string): Uint8Array<ArrayBuffer> {
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const digits = text.slice(0, text.length - padding);
  const last = alphabet.indexOf(digits.charAt(digits.length - 1));
  const unusedBits = padding === 2 ? 15 : padding === 1 ? 3 : 0;
  if (text.length % 4 || /[^A-Za-z0-9+/]/.test(digits) || (last & unusedBits)) {
    throw new TypeError("invalid_base64");
  }
  return Uint8Array.from(atob(text), char => char.charCodeAt(0));
}

export function base64UrlEncode(bytes: Uint8Array): string {
  return base64Encode(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> {
  if (text.length % 4 === 1 || /[^A-Za-z0-9_-]/.test(text)) throw new TypeError("invalid_base64url");
  const padded = text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - text.length % 4) % 4);
  return base64Decode(padded);
}

export function hexEncode(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function hexDecode(text: string): Uint8Array<ArrayBuffer> {
  if (text.length % 2 || /[^a-fA-F0-9]/.test(text)) throw new TypeError("invalid_hex");
  const bytes = new Uint8Array(text.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

export function utf8Encode(text: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(text);
}

export function utf8Decode(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

/** Copy only the view's bytes into privately owned memory for WebCrypto. */
export function toArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(bytes);
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", toArrayBufferBytes(bytes)));
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let difference = Number(a.length !== b.length);
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return difference === 0;
}

/** Portable WebCrypto key handle type usable under both WebWorker and Node.js TypeScript libs. */
export type WebCryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
