/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { RestAPI } from "@api/RestAPI";
import { log } from "@utils/Logger";
import { downloadToDownloads } from "@utils/native";

import { blobKeyFor, ensureAvatarBlob, hasLocalBlob, isImageUnavailable, removeLocalBlob } from "../../store";
import { avatarUrlForRecord, buildAvatarUrlFallbacks, recordCdnSize } from "../../cdnUrl";
import { bytesToDataUrl, fetchImageBytes } from "../../sync/image";
import { settings } from "../../settings";
import { recordUserAvatar, resolveKnownUser } from "../../tracking";
import type { AvatarRecord } from "../../store";
import { COPY_SIZE, copyText, pad2, toast } from "../common";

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

/** Fixed download resolution from the setting, or null for "All" (original). */
export function downloadSizeFor(rec: AvatarRecord): number | null {
    const raw = settings.store.downloadResolution;
    if (!raw || raw === "all") return null;
    const size = Number(raw);
    if (!Number.isFinite(size) || size <= 0) return null;
    return recordCdnSize(rec, size);
}

/** Downloads the CDN copy at the configured size. Discord resizes every
 *  format itself, so a GIF stays animated and a PNG stays a PNG. */
async function downloadAtSize(userId: string, rec: AvatarRecord, size: number, filename: string): Promise<boolean> {
    const formats = [rec.format, ...(["png", "webp", "gif"] as const).filter(f => f !== rec.format)];
    for (const format of formats) {
        const urls = buildAvatarUrlFallbacks(userId, rec.hash, format, rec.avatarId, [size]);
        for (const url of urls) {
            const named = filename.replace(/\.[a-z0-9]+$/i, `.${format}`);
            if (downloadToDownloads?.(url, named)) return true;
        }
    }
    return false;
}

export async function downloadAvatar(userId: string, rec: AvatarRecord): Promise<void> {
    const user = resolveKnownUser(userId);
    const username = user?.username ?? userId;
    const date = new Date(rec.timestamp);
    const filename = `avatar-${username}-${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}-${rec.hash}.${rec.format}`;
    try {
        const target = downloadSizeFor(rec);
        if (target !== null) {
            if (await downloadAtSize(userId, rec, target, filename)) {
                toast("Avatar downloaded", "success");
                return;
            }
            // The CDN no longer serves that size (a replaced avatar only keeps
            // some variants). Fall back to the stored copy at its own size.
            toast("Requested size unavailable, saving the original", "warning");
        }
        if (!hasLocalBlob(userId, rec)) await ensureAvatarBlob(userId, rec).catch(() => false);
        if (hasLocalBlob(userId, rec)) {
            const hostBlobs = (globalThis as any).equicord?.blobs;
            if (hostBlobs?.saveToDownloads?.(blobKeyFor(userId, rec.hash, rec.format), filename)) {
                toast("Avatar downloaded", "success");
                return;
            }
        }
        if (isImageUnavailable(userId, rec)) {
            copyText(copyUrlForRecord(userId, rec), "Failed to load image, copied URL instead", "Failed to download avatar");
            return;
        }
        if (!downloadToDownloads) {
            toast("Failed to download avatar", "critical");
            return;
        }
        const ok = downloadToDownloads(copyUrlForRecord(userId, rec), filename);
        if (ok === false) toast("Failed to download avatar", "critical");
        else toast("Downloading avatar…", "info");
    } catch (e) {
        log.warn("Downloading avatar failed", e);
        toast("Failed to download avatar", "critical");
    }
}
