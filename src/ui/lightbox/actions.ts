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
import { zipSync } from "fflate";

import { buildAvatarUrlFallbacks } from "../../cdnUrl";
import { BLOB_FETCH_SIZES, BLOB_FETCH_TIMEOUT_MS, IMPORT_MAX_FILE_BYTES } from "../../config";
import { settings } from "../../settings";
import {
    AvatarCropRect,
    AvatarRecord,
    avatarToDataUrl,
    buildAvatarRecord,
    buildAvatarUrl,
    exportHistory,
    fetchAvatarBlob,
    getHistory,
    parseImport,
    pickedImageToDataUrl,
    recordAvatarSeen
} from "../../store";
import { markOwnRequest } from "../../sync/ownRequests";
import { copyImageToClipboard } from "../imageClipboard";
import { recordCdnSize } from "../useAvatarImage";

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
    // One deadline for the whole candidate walk: a dead CDN could otherwise
    // hold a download for 6 × 20 s per avatar.
    const deadline = Date.now() + BLOB_FETCH_TIMEOUT_MS;
    for (const format of formats) {
        const urls = buildAvatarUrlFallbacks(userId, rec.hash, format, rec.avatarId, [size]);
        for (const url of urls) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) return null;
            // Own request: the resource sweep must not mistake this download for
            // an avatar the user is actually wearing right now.
            markOwnRequest(url);
            const control = new AbortController();
            const timer = setTimeout(() => control.abort(), Math.min(BLOB_FETCH_TIMEOUT_MS, remaining));
            try {
                const res = await fetch(url, { credentials: "omit", signal: control.signal });
                if (!res.ok) continue;
                const type = (res.headers.get("content-type") ?? "").toLowerCase().split(";")[0].trim();
                // A 200 can still be an error page; never hand that to a save dialog.
                if (type && !type.startsWith("image/") && type !== "application/octet-stream") continue;
                const blob = await res.blob();
                if (blob.size > 0) return blob;
            } catch {
                // try the next candidate
            } finally {
                clearTimeout(timer);
            }
        }
    }
    return null;
}

function formatForBlob(blob: Blob | null, rec: AvatarRecord): "gif" | "webp" | "png" {
    const mime = (blob?.type ?? "").toLowerCase().split(";")[0].trim();
    return mime === "image/gif"
        ? "gif"
        : mime === "image/webp"
            ? "webp"
            : mime === "image/png" ? "png" : rec.format;
}

/** The record's image at the configured download resolution: the stored copy
 *  when it already covers the requested bucket (no network), otherwise the
 *  matching Discord CDN size. Null when the setting is "All" or no candidate
 *  exists. */
async function fetchAtRequestedResolution(userId: string, rec: AvatarRecord): Promise<Blob | null> {
    const target = downloadSizeFor(rec);
    if (target === null) return null;
    const native = Math.max(rec.width || 0, rec.height || 0);
    if (rec.hasBlob && native > 0 && target >= native) {
        const local = await fetchAvatarBlob(userId, rec, true);
        if (local) return local;
    }
    return fetchAvatarBlobAtSize(userId, rec, target);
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
            const sized = await fetchAtRequestedResolution(userId, rec);
            if (sized) {
                const ext = formatForBlob(sized, rec);
                saveBlobFile(new File([sized], `${filename}.${ext}`, { type: sized.type || `image/${ext}` }));
                showToast({ text: "Avatar downloaded", variant: "success" });
                return;
            }
            // A replaced avatar only keeps some CDN variants. Fall back to the
            // stored copy at its own size instead of failing.
            showToast({ text: "Requested size unavailable, saving the original", variant: "default" });
        }
        const blob = await fetchAvatarBlob(userId, rec, true);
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

/** Bulk download as a single archive: one save dialog instead of N dialogs
 *  triggered one after another by selected avatars. */
export async function downloadAvatarsArchive(
    targets: Array<{ userId: string; rec: AvatarRecord; }>
): Promise<void> {
    try {
        const files: Record<string, Uint8Array> = {};
        const names = new Set<string>();
        let saved = 0;
        let failed = 0;
        for (const { userId, rec } of targets) {
            const blob = await fetchAtRequestedResolution(userId, rec) ?? await fetchAvatarBlob(userId, rec, true);
            if (!blob) {
                failed++;
                continue;
            }
            const username = UserStore.getUser(userId)?.username ?? userId;
            const format = formatForBlob(blob, rec);
            const base = `avatar-${username}-${moment(rec.timestamp).format("YYYY-MM-DD")}-${rec.hash}`;
            let name = `${base}.${format}`;
            let i = 2;
            while (names.has(name)) name = `${base} (${i++}).${format}`;
            names.add(name);
            files[name] = new Uint8Array(await blob.arrayBuffer());
            saved++;
        }
        if (!saved) {
            showToast({ text: "No avatars could be downloaded", variant: "critical" });
            return;
        }
        const archive = zipSync(files, { level: 0 });
        saveBlobFile(new File(
            [archive as unknown as BlobPart],
            `avatar-history-${new Date().toISOString().slice(0, 10)}.zip`,
            { type: "application/zip" }
        ));
        showToast({
            text: failed
                ? `Downloaded ${saved} avatar${saved === 1 ? "" : "s"} (${failed} failed)`
                : `Downloaded ${saved} avatar${saved === 1 ? "" : "s"}`,
            variant: failed ? "default" : "success"
        });
    } catch (e) {
        log.warn("Failed to download avatars archive", e);
        showToast({ text: "Failed to download selected avatars", variant: "critical" });
    }
}

export async function copyAvatarImage(userId: string, rec: AvatarRecord, sourceUrl?: string): Promise<void> {
    try {
        const blob = await fetchAvatarBlob(userId, rec, true);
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
    const me = UserStore.getCurrentUser();
    const user = UserStore.getUser(userId) ?? (me?.id === userId ? me : undefined);
    const avatar = user?.avatar;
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
        const dataUrl = await avatarToDataUrl(userId, rec, crop, true);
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
export async function exportHistoryFile(onProgress?: (done: number, total: number) => void): Promise<void> {
    try {
        const blob = await exportHistory(onProgress);
        saveFile(new File([blob], `avatar-history-${new Date().toISOString().slice(0, 10)}.json`, { type: "application/json" }));
    } catch {
        showToast({ text: "Failed to export avatar history", variant: "critical" });
    }
}

/** Imports an avatar-history JSON file. Shows its own toasts. */
export async function importHistoryFile(file: File, onProgress?: (done: number, total: number) => void): Promise<void> {
    if (file.size > IMPORT_MAX_FILE_BYTES) {
        showToast({ text: "Avatar history file is too large", variant: "critical" });
        return;
    }
    try {
        const imported = await parseImport(await file.text(), onProgress);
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
