/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { RestAPI } from "@api/RestAPI";
import { log } from "@utils/Logger";
import { downloadToDownloads } from "@utils/native";

import { blobKeyFor, ensureAvatarBlob, hasLocalBlob, isImageUnavailable, readBlobDataUrl } from "../../store";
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

export async function avatarDataUrl(userId: string, rec: AvatarRecord): Promise<string | null> {
    const local = readBlobDataUrl(userId, rec);
    if (local) return local;
    const bytes = await avatarBytes(userId, rec);
    return bytes ? bytesToDataUrl(bytes, rec.format) : null;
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
        const outSize = 512;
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

export async function applyAvatar(userId: string, rec: AvatarRecord): Promise<void> {
    await applyCroppedAvatar(userId, rec, { x: 0, y: 0, size: 1 });
}

export async function downloadAvatar(userId: string, rec: AvatarRecord): Promise<void> {
    const user = resolveKnownUser(userId);
    const username = user?.username ?? userId;
    const date = new Date(rec.timestamp);
    const filename = `avatar-${username}-${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}-${rec.hash}.${rec.format}`;
    try {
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
