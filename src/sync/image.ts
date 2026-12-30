/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { AvatarFormat } from "../store/types";

const IMAGE_FETCH_TIMEOUT_MS = 20_000;

/** Fetches an https URL as bytes; null on network errors, timeout, non-2xx or empty answers.
 *  `timeoutMs` lets callers give a multi-request walk one shared deadline. */
export async function fetchImageBytes(url: string, timeoutMs = IMAGE_FETCH_TIMEOUT_MS): Promise<Uint8Array | null> {
    const AbortCtor = (globalThis as any).AbortController;
    const control = typeof AbortCtor === "function" ? new AbortCtor() : null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const init: any = { method: "GET" };
        if (control) init.signal = control.signal;
        const request = fetch(url, init);
        const timeout = new Promise<null>(resolve => {
            timer = setTimeout(() => {
                control?.abort();
                resolve(null);
            }, timeoutMs);
        });
        const res = await Promise.race([request, timeout]);
        if (!res || !res.ok) return null;
        const bytes = await res.bytes();
        return bytes && bytes.length ? bytes : null;
    } catch {
        return null;
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

export function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    const chunk = 4096;
    for (let i = 0; i < bytes.length; i += chunk) {
        const part = bytes.subarray(i, Math.min(bytes.length, i + chunk));
        binary += String.fromCharCode(...part);
    }
    return btoa(binary);
}

export function bytesToDataUrl(bytes: Uint8Array, format: AvatarFormat): string {
    return `data:image/${format};base64,${bytesToBase64(bytes)}`;
}

function readU16LE(bytes: Uint8Array, at: number): number {
    return bytes[at] | (bytes[at + 1] << 8);
}

function readU16BE(bytes: Uint8Array, at: number): number {
    return (bytes[at] << 8) | bytes[at + 1];
}

function readU24LE(bytes: Uint8Array, at: number): number {
    return bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
}

function readU32LE(bytes: Uint8Array, at: number): number {
    return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
}

function readU32BE(bytes: Uint8Array, at: number): number {
    return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

function ascii(bytes: Uint8Array, at: number, text: string): boolean {
    if (at + text.length > bytes.length) return false;
    for (let i = 0; i < text.length; i++) {
        if (bytes[at + i] !== text.charCodeAt(i)) return false;
    }
    return true;
}

/** Reads the intrinsic image dimensions from the PNG, GIF or WebP header. */
export function parseImageDimensions(
    bytes: Uint8Array,
    format: AvatarFormat
): { width: number; height: number; } | null {
    if (!bytes || bytes.length < 10) return null;
    // JPEG is picked locally (picked images / clipboard); the callers pass
    // "png" as the fallback format for it, so detect the magic before that.
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
        let i = 2;
        while (i + 9 < bytes.length) {
            if (bytes[i] !== 0xff) {
                i++;
                continue;
            }
            const marker = bytes[i + 1];
            if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
                i += 2;
                continue;
            }
            const length = readU16BE(bytes, i + 2);
            if (length < 2) return null;
            const isSof = (marker >= 0xc0 && marker <= 0xc3)
                || (marker >= 0xc5 && marker <= 0xc7)
                || (marker >= 0xc9 && marker <= 0xcb)
                || (marker >= 0xcd && marker <= 0xcf);
            if (isSof) {
                const height = readU16BE(bytes, i + 5);
                const width = readU16BE(bytes, i + 7);
                return width && height ? { width, height } : null;
            }
            i += 2 + length;
        }
        return null;
    }
    if (format === "png") {
        if (bytes.length < 24
            || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
        const width = readU32BE(bytes, 16);
        const height = readU32BE(bytes, 20);
        return width && height ? { width, height } : null;
    }
    if (format === "gif") {
        if (!ascii(bytes, 0, "GIF")) return null;
        const width = readU16LE(bytes, 6);
        const height = readU16LE(bytes, 8);
        return width && height ? { width, height } : null;
    }
    if (format === "webp") {
        if (bytes.length < 30 || !ascii(bytes, 0, "RIFF") || !ascii(bytes, 8, "WEBP")) return null;
        if (ascii(bytes, 12, "VP8X")) {
            return { width: readU24LE(bytes, 24) + 1, height: readU24LE(bytes, 27) + 1 };
        }
        if (ascii(bytes, 12, "VP8 ")) {
            if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
            const width = readU16LE(bytes, 26) & 0x3fff;
            const height = readU16LE(bytes, 28) & 0x3fff;
            return width && height ? { width, height } : null;
        }
        if (ascii(bytes, 12, "VP8L")) {
            if (bytes[20] !== 0x2f) return null;
            const bits = readU32LE(bytes, 21);
            const width = (bits & 0x3fff) + 1;
            const height = ((bits >>> 14) & 0x3fff) + 1;
            return width && height ? { width, height } : null;
        }
    }
    return null;
}
