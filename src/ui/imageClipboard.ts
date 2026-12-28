/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { bytesToBase64 } from "../sync/image";

export interface ClipboardImage {
    bytes: Uint8Array;
    format: string;
}

const SUPPORTED_FORMATS = ["png", "jpeg", "webp", "gif", "bmp"];

function base64ToBytes(b64: string): Uint8Array | null {
    try {
        const binary = atob(b64);
        const out = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
        return out;
    } catch {
        return null;
    }
}

export function normalizeImageFormat(format: unknown): string {
    let name = String(format ?? "").trim().toLowerCase();
    if (name.startsWith("image/")) name = name.slice(6);
    return name === "jpg" ? "jpeg" : name;
}

export function isSupportedClipboardImageFormat(format: string): boolean {
    return SUPPORTED_FORMATS.includes(format);
}

/** Reads the first image on the system clipboard, or null when there is none. */
export function readClipboardImage(): ClipboardImage | null {
    const read = (globalThis as any).equicord?.native?.readClipboardImage;
    if (typeof read !== "function") throw new Error("Image clipboard is not available");
    const image = read();
    if (!image || typeof image.bytesBase64 !== "string" || !image.bytesBase64) return null;
    const bytes = base64ToBytes(image.bytesBase64);
    if (!bytes?.length) throw new Error("Invalid clipboard image data");
    return { bytes, format: normalizeImageFormat(image.format ?? "png") };
}

function detectImageFormat(bytes: Uint8Array): string | null {
    if (bytes.length >= 8
        && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "png";
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
    if (bytes.length >= 6
        && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "gif";
    if (bytes.length >= 12
        && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
        && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "webp";
    if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "bmp";
    return null;
}

async function convertToPng(bytes: Uint8Array): Promise<Uint8Array | null> {
    const images = (globalThis as any).equicord?.images;
    if (!images?.decode || !images?.canvas || !images?.encodePng) return null;
    const frames: any[] = await images.decode(bytes);
    if (!Array.isArray(frames) || !frames.length) return null;
    const first = frames[0];
    const width = Number(first?.width) || 0;
    const height = Number(first?.height) || 0;
    if (!width || !height) return null;
    const canvas = await images.canvas(width, height, [{
        image: first,
        x: 0,
        y: 0,
        width,
        height
    }]);
    return await images.encodePng(canvas);
}

/** Copies an avatar image to the system clipboard as PNG, converting other formats. */
export async function copyImageBytesToClipboard(bytes: Uint8Array): Promise<boolean> {
    const write = (globalThis as any).equicord?.native?.writeClipboardImage;
    if (typeof write !== "function" || !bytes.length) return false;
    const format = detectImageFormat(bytes);
    if (!format || !isSupportedClipboardImageFormat(format)) return false;
    let pngBytes = bytes;
    if (format !== "png") {
        const converted = await convertToPng(bytes);
        if (!converted?.length) return false;
        pngBytes = converted;
    }
    return Boolean(write(bytesToBase64(pngBytes), "png"));
}
