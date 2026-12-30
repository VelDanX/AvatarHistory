/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { RestAPI } from "@api/RestAPI";
import { log } from "@utils/Logger";

import { BLOB_FETCH_SIZES } from "../../config";
import {
    blobKeyFor,
    ensureAvatarBlob,
    getHistory,
    hasLocalBlob,
    isImageUnavailable,
    removeLocalBlob,
    sameHash,
    writeLocalBlob
} from "../../store";
import { avatarFormatsFor, avatarUrlForRecord, buildAvatarUrlFallbacks, recordCdnSize } from "../../cdnUrl";
import { bytesToDataUrl, fetchImageBytes, parseImageDimensions } from "../../sync/image";
import { settings } from "../../settings";
import { recordUserAvatar, resolveKnownUser } from "../../tracking";
import type { AvatarFormat, AvatarRecord } from "../../store";
import { COPY_SIZE, copyText, pad2, toast } from "../common";
import { copyImageBytesToClipboard } from "../imageClipboard";

export function copyUrlForRecord(userId: string, rec: AvatarRecord): string {
    return avatarUrlForRecord(userId, rec, recordCdnSize(rec, COPY_SIZE));
}

export interface AvatarCropRect {
    x: number;
    y: number;
    size: number;
}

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

async function avatarBytes(userId: string, rec: AvatarRecord): Promise<Uint8Array | null> {
    const host = (globalThis as any).equicord?.blobs;
    if (hasLocalBlob(userId, rec)) {
        const data = host?.read?.(blobKeyFor(userId, rec.hash, rec.format));
        if (typeof data === "string" && data) {
            const bytes = base64ToBytes(data);
            if (bytes?.length) return bytes;
        }
    }
    const sizes = [recordCdnSize(rec, COPY_SIZE)];
    const urls = buildAvatarUrlFallbacks(userId, rec.hash, rec.format, rec.avatarId, sizes);
    for (const url of urls) {
        const bytes = await fetchImageBytes(url);
        if (bytes) return bytes;
    }
    return null;
}

/** Crops the selected historical avatar to a square and applies it to the current user. */
export async function applyCroppedAvatar(userId: string, rec: AvatarRecord, crop: AvatarCropRect): Promise<boolean> {
    try {
        const bytes = await avatarBytes(userId, rec);
        if (!bytes) {
            toast("Could not load the avatar image", "critical");
            return false;
        }
        const images = (globalThis as any).equicord?.images;
        if (!images?.decode || !images?.canvas || !images?.encodePng) {
            toast("Image editing is not available on this platform", "warning");
            return false;
        }
        const frames: any[] = await images.decode(bytes);
        if (!Array.isArray(frames) || !frames.length) {
            toast("Could not decode the avatar image", "critical");
            return false;
        }
        const side = Math.min(1, Math.max(0.05, crop.size));
        const x = Math.min(Math.max(0, crop.x), 1 - side);
        const y = Math.min(Math.max(0, crop.y), 1 - side);
        // Use the frame's own resolution instead of upscaling everything to 512.
        const firstWidth = Number(frames[0]?.width) || 512;
        const firstHeight = Number(frames[0]?.height) || 512;
        const outSize = Math.min(1024, Math.max(1, Math.round(Math.min(firstWidth, firstHeight) * side)));
        const scaled = Math.round(outSize / side);
        const layers = [{
            image: frames[0],
            x: -Math.round(x * scaled),
            y: -Math.round(y * scaled),
            width: scaled,
            height: scaled
        }];
        const cropped: any[] = [];
        if (frames.length > 1) {
            // Animated avatars need the crop applied to every frame.
            for (const frame of frames) {
                const scaledFrame = Math.round(outSize / side);
                const result = await images.canvas(outSize, outSize, [{
                    image: frame,
                    x: -Math.round(x * scaledFrame),
                    y: -Math.round(y * scaledFrame),
                    width: scaledFrame,
                    height: scaledFrame
                }]);
                if (typeof frame.delay === "number") result.delay = frame.delay;
                cropped.push(result);
            }
        }
        const encode = async (): Promise<{ bytes: Uint8Array; format: "png" | "gif"; }> => {
            if (cropped.length > 1) return { bytes: await images.encodeGif(cropped), format: "gif" };
            if (cropped.length === 1) return { bytes: await images.encodePng(cropped[0]), format: "png" };
            const single = await images.canvas(outSize, outSize, layers);
            return { bytes: await images.encodePng(single), format: "png" };
        };
        const encoded = await encode();
        const dataUrl = bytesToDataUrl(encoded.bytes, encoded.format);
        const res: any = await RestAPI.patch({ url: "/users/@me", body: { avatar: dataUrl } });
        const body = res?.body ?? res;
        if (settings.store.trackSelf && body && typeof body.id === "string" && typeof body.avatar === "string") {
            try {
                await recordUserAvatar(body);
            } catch (e) {
                log.warn("Recording updated avatar failed", e);
            }
        }
        toast("Avatar updated", "success");
        return true;
    } catch (err) {
        log.warn("Setting avatar failed", err);
        const message = (err as { body?: { message?: string; }; message?: string; })?.body?.message
            ?? (err instanceof Error ? err.message : "");
        if (/nitro|premium/i.test(message)) {
            toast("Animated avatars require Nitro", "critical");
        } else if (/not available on this platform|RestAPI is not available/i.test(message)) {
            toast("Setting avatar is not available on this platform", "warning");
        } else {
            toast("Failed to set avatar", "critical");
        }
        return false;
    }
}

/** Applies a locally picked image (stored under a temporary blob key) with the chosen crop. */
export async function applyLocalCroppedAvatar(key: string, name: string, crop: AvatarCropRect): Promise<boolean> {
    try {
        const host = (globalThis as any).equicord?.blobs;
        const raw = host?.read?.(key);
        const bytes = typeof raw === "string" && raw ? base64ToBytes(raw) : null;
        if (!bytes?.length) {
            toast("Could not read the selected image", "critical");
            return false;
        }
        const lower = name.toLowerCase();
        const format: "png" | "gif" | "webp" = lower.endsWith(".gif")
            ? "gif"
            : lower.endsWith(".webp") ? "webp" : "png";
        const images = (globalThis as any).equicord?.images;
        if (!images?.decode || !images?.canvas || !images?.encodePng) {
            toast("Image editing is not available on this platform", "warning");
            return false;
        }
        const frames: any[] = await images.decode(bytes);
        if (!Array.isArray(frames) || !frames.length) {
            toast("Could not decode the selected image", "critical");
            return false;
        }
        const side = Math.min(1, Math.max(0.05, crop.size));
        const x = Math.min(Math.max(0, crop.x), 1 - side);
        const y = Math.min(Math.max(0, crop.y), 1 - side);
        const firstWidth = Number(frames[0]?.width) || 512;
        const firstHeight = Number(frames[0]?.height) || 512;
        const outSize = Math.min(1024, Math.max(1, Math.round(Math.min(firstWidth, firstHeight) * side)));
        const scaled = Math.round(outSize / side);
        const cropFrame = async (frame: any): Promise<any> => {
            const result = await images.canvas(outSize, outSize, [{
                image: frame,
                x: -Math.round(x * scaled),
                y: -Math.round(y * scaled),
                width: scaled,
                height: scaled
            }]);
            if (typeof frame.delay === "number") result.delay = frame.delay;
            return result;
        };
        // Animated files keep every frame; stills use one canvas.
        let dataUrl: string;
        if (frames.length > 1) {
            const cropped: any[] = [];
            for (const frame of frames) cropped.push(await cropFrame(frame));
            dataUrl = bytesToDataUrl(await images.encodeGif(cropped), "gif");
        } else {
            const single = await images.canvas(outSize, outSize, [{
                image: frames[0],
                x: -Math.round(x * scaled),
                y: -Math.round(y * scaled),
                width: scaled,
                height: scaled
            }]);
            dataUrl = bytesToDataUrl(await images.encodePng(single), "png");
        }
        const res: any = await RestAPI.patch({ url: "/users/@me", body: { avatar: dataUrl } });
        const body = res?.body ?? res;
        if (settings.store.trackSelf && body && typeof body.id === "string" && typeof body.avatar === "string") {
            try {
                await recordUserAvatar(body);
            } catch (e) {
                log.warn("Recording updated avatar failed", e);
            }
        }
        removeLocalBlob(key);
        toast("Avatar updated", "success");
        return true;
    } catch (err) {
        log.warn("Setting local avatar failed", err);
        const message = (err as { body?: { message?: string; }; message?: string; })?.body?.message
            ?? (err instanceof Error ? err.message : "");
        if (/nitro|premium/i.test(message)) {
            toast("Animated avatars require Nitro", "critical");
        } else {
            toast("Failed to set avatar", "critical");
        }
        return false;
    }
}

/** Copies the historical avatar image to the system clipboard as PNG. */
export async function copyAvatarImage(userId: string, rec: AvatarRecord): Promise<void> {
    try {
        const bytes = await avatarBytes(userId, rec);
        if (!bytes) {
            toast("Could not load the avatar image", "critical");
            return;
        }
        if (!await copyImageBytesToClipboard(bytes)) {
            toast("Failed to copy avatar image", "critical");
            return;
        }
        toast("Avatar copied to clipboard", "success");
    } catch (e) {
        log.warn("Failed to copy avatar image", userId, rec.hash, e);
        toast("Failed to copy avatar image", "critical");
    }
}

/** Fixed download resolution from the setting, or null for "All" (original). */
export function downloadSizeFor(rec: AvatarRecord): number | null {
    const raw = settings.store.downloadResolution;
    if (!raw || raw === "all") return null;
    const size = Number(raw);
    if (!Number.isFinite(size) || size <= 0) return null;
    return recordCdnSize(rec, size);
}

function liveRecord(userId: string, rec: AvatarRecord): AvatarRecord {
    return getHistory(userId).find(item => sameHash(item.hash, rec.hash)) ?? rec;
}

function downloadFilename(username: string, rec: AvatarRecord, format: AvatarFormat): string {
    const date = new Date(rec.timestamp);
    return `avatar-${username}-${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}-${rec.hash}.${format}`;
}

let downloadTempCounter = 0;

/** Saves verified image bytes through a temporary host blob so the write into
 *  Downloads is synchronous and its result is known. */
function saveBytesToDownloads(
    userId: string,
    bytes: Uint8Array,
    format: AvatarFormat,
    filename: string
): boolean {
    const key = `${userId}/download-${Date.now()}-${++downloadTempCounter}.${format}`;
    if (!writeLocalBlob(key, bytes)) return false;
    try {
        const hostBlobs = (globalThis as any).equicord?.blobs;
        return Boolean(hostBlobs?.saveToDownloads?.(key, filename));
    } finally {
        removeLocalBlob(key);
    }
}

type SaveOutcome = "saved" | "cancelled" | "failed";

/** Only a bridge that lost the save task ever reaches the timeout; a real save dialog can stay open this long. */
const SAVE_DIALOG_TIMEOUT_MS = 10 * 60_000;

/** Races the host save so a task the bridge never settles still ends in a toast instead of a silent hang. */
function withSaveTimeout<T>(save: T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Saving timed out")), SAVE_DIALOG_TIMEOUT_MS);
        Promise.resolve(save).then(
            value => { clearTimeout(timer); resolve(value); },
            error => { clearTimeout(timer); reject(error); }
        );
    });
}

export interface DownloadAvatarOptions {
    /** Write straight into the Downloads folder instead of asking for a location. */
    direct?: boolean;
    /** Suppress the per-file success toast (bulk downloads show one summary). */
    quiet?: boolean;
}

/** Fetches a verified image from the CDN, at a fixed size or the original
 *  quality fallback chain. */
async function fetchImageForDownload(
    userId: string,
    rec: AvatarRecord,
    size: number | null
): Promise<{ bytes: Uint8Array; format: AvatarFormat; } | null> {
    const formats = avatarFormatsFor(rec.format);
    for (const [formatIndex, format] of formats.entries()) {
        const sizes = size === null
            ? (formatIndex === 0 ? BLOB_FETCH_SIZES : [BLOB_FETCH_SIZES[0]])
            : [size];
        const urls = buildAvatarUrlFallbacks(userId, rec.hash, format, rec.avatarId, sizes);
        for (const url of urls) {
            const bytes = await fetchImageBytes(url);
            if (!bytes || !parseImageDimensions(bytes, format)) continue;
            return { bytes, format };
        }
    }
    return null;
}

export async function downloadAvatar(
    userId: string,
    rec: AvatarRecord,
    options: DownloadAvatarOptions = {}
): Promise<boolean> {
    const initial = liveRecord(userId, rec);
    const user = resolveKnownUser(userId);
    const username = user?.username ?? userId;
    const direct = options.direct === true;
    const quiet = options.quiet === true;
    const saveBytes = async (
        bytes: Uint8Array,
        format: AvatarFormat,
        filename: string
    ): Promise<SaveOutcome> => {
        if (direct) return saveBytesToDownloads(userId, bytes, format, filename) ? "saved" : "failed";
        const files = (globalThis as any).equicord?.files;
        if (typeof files?.saveBytes !== "function") {
            return saveBytesToDownloads(userId, bytes, format, filename) ? "saved" : "failed";
        }
        try {
            const saved = await withSaveTimeout(files.saveBytes(filename, bytes));
            return saved ? "saved" : "cancelled";
        } catch (e) {
            log.warn("Saving avatar file failed", e);
            return "failed";
        }
    };
    const acceptSaved = (outcome: SaveOutcome): boolean => {
        if (outcome === "saved") {
            if (!quiet) toast("Avatar downloaded", "success");
        } else if (outcome === "cancelled") {
            if (!quiet) toast("Download cancelled", "info");
        }
        return outcome === "saved";
    };
    try {
        const target = downloadSizeFor(initial);
        if (target !== null) {
            // A local copy that already covers the requested bucket cannot be
            // improved by fetching the same pixels from the CDN again.
            const native = Math.max(initial.width || 0, initial.height || 0);
            if (hasLocalBlob(userId, initial) && native > 0 && target >= native) {
                const raw = (globalThis as any).equicord?.blobs?.read?.(blobKeyFor(userId, initial.hash, initial.format));
                const bytes = typeof raw === "string" && raw ? base64ToBytes(raw) : null;
                if (bytes?.length) {
                    const outcome = await saveBytes(bytes, initial.format, downloadFilename(username, initial, initial.format));
                    if (outcome !== "failed") return acceptSaved(outcome);
                }
            }
            const sized = await fetchImageForDownload(userId, initial, target);
            if (sized) {
                const outcome = await saveBytes(sized.bytes, sized.format, downloadFilename(username, initial, sized.format));
                if (outcome !== "failed") return acceptSaved(outcome);
                if (!direct) {
                    toast("Failed to download avatar", "critical");
                    return false;
                }
            } else {
                toast("Requested size unavailable, saving the original", "warning");
            }
        }
        let current = liveRecord(userId, initial);
        if (!hasLocalBlob(userId, current)) {
            await ensureAvatarBlob(userId, current).catch(() => false);
            current = liveRecord(userId, initial);
        }
        if (hasLocalBlob(userId, current)) {
            const hostBlobs = (globalThis as any).equicord?.blobs;
            const format = current.format;
            const filename = downloadFilename(username, current, format);
            const key = blobKeyFor(userId, current.hash, format);
            if (direct) {
                if (hostBlobs?.saveToDownloads?.(key, filename)) {
                    if (!quiet) toast("Avatar downloaded", "success");
                    return true;
                }
            } else {
                const raw = hostBlobs?.read?.(key);
                const bytes = typeof raw === "string" && raw ? base64ToBytes(raw) : null;
                if (bytes?.length) {
                    const outcome = await saveBytes(bytes, format, filename);
                    if (outcome !== "failed") return acceptSaved(outcome);
                    toast("Failed to download avatar", "critical");
                    return false;
                }
            }
        }
        if (isImageUnavailable(userId, current)) {
            copyText(copyUrlForRecord(userId, current), "Failed to load image, copied URL instead", "Failed to download avatar");
            return false;
        }
        const original = await fetchImageForDownload(userId, current, null);
        if (original) {
            const outcome = await saveBytes(original.bytes, original.format, downloadFilename(username, current, original.format));
            if (outcome !== "failed") return acceptSaved(outcome);
        }
        toast("Failed to download avatar", "critical");
        return false;
    } catch (e) {
        log.warn("Downloading avatar failed", e);
        toast("Failed to download avatar", "critical");
        return false;
    }
}
