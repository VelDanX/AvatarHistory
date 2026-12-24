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

export async function avatarDataUrl(userId: string, rec: AvatarRecord): Promise<string | null> {
    const local = readBlobDataUrl(userId, rec);
    if (local) return local;
    const sizes = [recordCdnSize(rec, COPY_SIZE)];
    const urls = buildAvatarUrlFallbacks(userId, rec.hash, rec.format, rec.avatarId, sizes);
    for (const url of urls) {
        const bytes = await fetchImageBytes(url);
        if (bytes) return bytesToDataUrl(bytes, rec.format);
    }
    return null;
}

export async function applyAvatar(userId: string, rec: AvatarRecord): Promise<void> {
    try {
        const dataUrl = await avatarDataUrl(userId, rec);
        if (!dataUrl) {
            toast("Could not load the avatar image", "critical");
            return;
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
        toast("Avatar updated", "success");
    } catch (err) {
        log.warn("Setting avatar failed", err);
        const message = (err as { body?: { message?: string; }; message?: string; })?.body?.message
            ?? (err instanceof Error ? err.message : "");
        if (/nitro|premium/i.test(message)) {
            toast("Animated avatars require Nitro", "critical");
        } else if (/not available on this platform|RestAPI is not available/i.test(message)) {
            toast("Setting avatar is not available on this platform yet", "warning");
        } else {
            toast("Failed to set avatar", "critical");
        }
    }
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
