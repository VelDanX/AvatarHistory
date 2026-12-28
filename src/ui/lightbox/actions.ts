/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { copyWithToast } from "@utils/discord";
import { Logger } from "@utils/Logger";
import { saveFile } from "@utils/web";
import { User } from "@vencord/discord-types";
import { FluxDispatcher, moment, RestAPI, showToast, UserStore } from "@webpack/common";

import { BLOB_FETCH_SIZES, IMPORT_MAX_FILE_BYTES } from "../../config";
import {
    AvatarRecord,
    AvatarCropRect,
    avatarToDataUrl,
    pickedImageToDataUrl,
    buildAvatarRecord,
    buildAvatarUrl,
    exportHistory,
    fetchAvatarBlob,
    getHistory,
    parseImport,
    recordAvatarSeen
} from "../../store";
import { recordCdnSize } from "../useAvatarImage";
import { buildAvatarUrlFallbacks } from "../../cdnUrl";
import { settings } from "../../settings";
import { copyImageToClipboard } from "../imageClipboard";

const log = new Logger("AvatarHistory");

/** Anchor download with a delayed URL revoke so Electron has time to start the write. */
function saveBlobFile(file: File): void {
    const url = URL.createObjectURL(file);
    const a = document.createElement("a");
    a.href = url;
    a.download = file.name;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
        a.remove();
        URL.revokeObjectURL(url);
    }, 30_000);
}

/** Fixed download resolution from the setting, or null for "All" (original). */
export function downloadSizeFor(rec: AvatarRecord): number | null {
    const raw = settings.store.downloadResolution;
    if (!raw || raw === "all") return null;
    const size = Number(raw);
    if (!Number.isFinite(size) || size <= 0) return null;
    return recordCdnSize(rec, size);
}

async function fetchAvatarBlobAtSize(userId: string, rec: AvatarRecord, size: number): Promise<Blob | null> {
    const formats = [rec.format, ...(["png", "webp", "gif"] as const).filter(f => f !== rec.format)];
    for (const format of formats) {
        const urls = buildAvatarUrlFallbacks(userId, rec.hash, format, rec.avatarId, [size]);
        for (const url of urls) {
            try {
                const res = await fetch(url);
                if (!res.ok) continue;
                const blob = await res.blob();
                if (blob.size > 0) return blob;
            } catch {
                // try the next candidate
            }
        }
    }
    return null;
}

export async function downloadAvatar(userId: string, rec: AvatarRecord): Promise<void> {
    try {
        const username = UserStore.getUser(userId)?.username ?? userId;
        const filename = `avatar-${username}-${moment(rec.timestamp).format("YYYY-MM-DD")}-${rec.hash}`;
        const target = downloadSizeFor(rec);
        if (target !== null) {
            // Discord resizes every format itself, so a GIF stays animated and
            // the format never changes. No local canvas resampling: that would
            // flatten animation and relabel still formats.
            const sized = await fetchAvatarBlobAtSize(userId, rec, target);
            if (sized) {
                const ext = sized.type === "image/gif" ? "gif" : sized.type === "image/webp" ? "webp" : "png";
                saveBlobFile(new File([sized], `${filename}.${ext}`, { type: sized.type || `image/${ext}` }));
                showToast({ text: "Avatar downloaded", variant: "success" });
                return;
            }
            // A replaced avatar only keeps some CDN variants. Fall back to the
            // stored copy at its own size instead of failing.
            showToast({ text: "Requested size unavailable, saving the original", variant: "warning" });
        }
        const blob = await fetchAvatarBlob(userId, rec);
        const mime = (blob?.type ?? "").toLowerCase().split(";")[0].trim();
        const format = mime === "image/gif"
            ? "gif"
            : mime === "image/webp"
                ? "webp"
                : mime === "image/png" ? "png" : rec.format;
        // Best quality first — the same preference fetchAvatarBlob uses. A dead
        // best-size is copied rather than worked around: the user gets a URL,
        // not a file, and any other size would be a guess too.
        const url = buildAvatarUrl(userId, rec.hash, format, recordCdnSize(rec, BLOB_FETCH_SIZES[0]), rec.avatarId);
        if (!blob) {
            await copyWithToast(url, "Failed to load image, copied URL instead");
            return;
        }
        saveBlobFile(new File(
            [blob],
            `${filename}.${format}`,
            { type: `image/${format}` }
        ));
        showToast({ text: "Avatar downloaded", variant: "success" });
    } catch (e) {
        log.warn("Failed to download avatar", userId, rec.hash, e);
        showToast({ text: "Failed to download avatar", variant: "critical" });
    }
}

export async function copyAvatarImage(userId: string, rec: AvatarRecord, sourceUrl?: string): Promise<void> {
    try {
        const blob = await fetchAvatarBlob(userId, rec);
        if (!blob) {
            showToast({ text: "Could not load the avatar image", variant: "critical" });
            return;
        }
        const url = sourceUrl ?? buildAvatarUrl(userId, rec.hash, rec.format, recordCdnSize(rec, BLOB_FETCH_SIZES[0]), rec.avatarId);
        await copyImageToClipboard(blob, url);
        showToast({ text: "Avatar copied to clipboard", variant: "success" });
    } catch (e) {
        log.warn("Failed to copy avatar image", userId, rec.hash, e);
        showToast({ text: "Failed to copy avatar image", variant: "critical" });
    }
}

export async function rememberCurrentAvatar(userId: string): Promise<boolean> {
    const avatar = UserStore.getUser(userId)?.avatar;
    if (!avatar) return false;
    const rec = buildAvatarRecord(avatar);
    await recordAvatarSeen(userId, rec);
    const newest = getHistory(userId)[0];
    if (newest && !newest.hasBlob) void fetchAvatarBlob(userId, newest);
    return true;
}

/** Sets the given historical avatar on the current user's profile. Shows its own toasts. */
export async function applyAvatar(userId: string, rec: AvatarRecord, crop?: AvatarCropRect): Promise<boolean> {
    try {
        const dataUrl = await avatarToDataUrl(userId, rec, crop);
        if (!dataUrl) {
            showToast({ text: "Could not load the avatar image", variant: "critical" });
            return false;
        }
        const res = await RestAPI.patch({ url: "/users/@me", body: { avatar: dataUrl } });
        const self = (res as { body?: User; })?.body;
        if (self?.id) FluxDispatcher.dispatch({ type: "CURRENT_USER_UPDATE", user: self });
        showToast({ text: "Avatar updated", variant: "success" });
        return true;
    } catch (err) {
        const e = err as { body?: { message?: string; }; };
        const message = e?.body?.message;
        if (/nitro|premium/i.test(message ?? "")) {
            showToast({ text: "Animated avatars require Nitro", variant: "critical" });
        } else {
            showToast({ text: "Failed to set avatar", variant: "critical" });
        }
        return false;
    }
}

/** Sets a locally picked image on the current user's profile, cropped to the chosen square. */
export async function applyPickedAvatar(file: File, crop?: AvatarCropRect): Promise<boolean> {
    try {
        const dataUrl = await pickedImageToDataUrl(file, crop);
        if (!dataUrl) {
            showToast({ text: "Could not load the selected image", variant: "critical" });
            return false;
        }
        const res = await RestAPI.patch({ url: "/users/@me", body: { avatar: dataUrl } });
        const self = (res as { body?: User; })?.body;
        if (self?.id) FluxDispatcher.dispatch({ type: "CURRENT_USER_UPDATE", user: self });
        showToast({ text: "Avatar updated", variant: "success" });
        return true;
    } catch (err) {
        const e = err as { body?: { message?: string; }; };
        const message = e?.body?.message;
        if (/nitro|premium/i.test(message ?? "")) {
            showToast({ text: "Animated avatars require Nitro", variant: "critical" });
        } else {
            showToast({ text: "Failed to set avatar", variant: "critical" });
        }
        return false;
    }
}

/** Exports all history to a JSON file download. Shows its own toast on failure. */
export async function exportHistoryFile(): Promise<void> {
    try {
        const blob = await exportHistory();
        saveFile(new File([blob], `avatar-history-${new Date().toISOString().slice(0, 10)}.json`, { type: "application/json" }));
    } catch {
        showToast({ text: "Failed to export avatar history", variant: "critical" });
    }
}

/** Imports an avatar-history JSON file. Shows its own toasts. */
export async function importHistoryFile(file: File): Promise<void> {
    if (file.size > IMPORT_MAX_FILE_BYTES) {
        showToast({ text: "Avatar history file is too large", variant: "critical" });
        return;
    }
    try {
        const imported = await parseImport(await file.text());
        showToast({
            text: imported ? `Imported ${imported} record${imported === 1 ? "" : "s"}` : "No new records in file",
            variant: imported ? "success" : "default"
        });
    } catch (err) {
        log.warn("Failed to import avatar history", err);
        const reason = err instanceof Error ? err.message : "";
        showToast({
            text: reason ? `Failed to import: ${reason}` : "Failed to import avatar history",
            variant: "critical"
        });
    }
}
