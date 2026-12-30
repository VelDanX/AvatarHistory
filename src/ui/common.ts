/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { UserStore } from "@api/Stores";
import { copyToClipboard } from "@utils/clipboard";
import { log } from "@utils/Logger";
import { confirmAction } from "@utils/modal";
import { showToast } from "@utils/native";

import { blobAssetPath, ensureAvatarBlob, hasLocalBlob, isImageUnavailable, touchBlobPath } from "../store";
import { avatarUrlForRecord, buildAvatarUrl, recordCdnSize } from "../cdnUrl";
import { getHistory, history } from "../store";
import { resetAndResync, resolveKnownUser } from "../tracking";
import type { AvatarRecord } from "../store";

export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const PREVIEW_COUNT = 4;
export const PREVIEW_THUMB_SIZE = 48;
export const RAIL_THUMB_SIZE = 60;
export const RAIL_SLOT_SIZE = 64;
export const COPY_SIZE = 1024;
export const THUMB_REQUEST_SIZE = 128;
export const ZOOM_MIN = 1;
export const ZOOM_MAX = 5;
// GPUI reports roughly 3 scroll units per wheel notch (opposite sign to the
// browser WheelEvent). The reference web lightbox uses exp(-deltaY * 0.0015)
// with ~120 px per notch: exp(0.18) ≈ 1.2x, so mirror that here as
// exp(+deltaY * 0.06).
export const ZOOM_STEP_FACTOR = 0.06;
export const WHEEL_DOUBLE_CLICK_MS = 500;



export function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

export function pad2(value: number): string {
    return value < 10 ? `0${value}` : String(value);
}

function formatDate(date: Date): string {
    return `${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}`;
}

export function formatDateTime(timestamp: number): string {
    const date = new Date(timestamp);
    const offsetMinutes = -date.getTimezoneOffset();
    const sign = offsetMinutes >= 0 ? "+" : "-";
    const abs = Math.abs(offsetMinutes);
    const hours = Math.floor(abs / 60);
    const minutes = abs % 60;
    const tz = minutes ? `${hours}:${pad2(minutes)}` : `${hours}`;
    return `${formatDate(date)} ${date.getHours()}:${pad2(date.getMinutes())} UTC${sign}${tz}`;
}

export function nameOf(user: any): string | undefined {
    return user?.global_name || user?.globalName || user?.username || undefined;
}

export function displayNameFor(userId: string, fallback = "Unknown user"): string {
    const me = UserStore.getCurrentUser();
    if (me?.id === userId) return nameOf(me) ?? fallback;
    const known = resolveKnownUser(userId)
        ?? (globalThis as any).equicord?.users?.get?.(userId)
        ?? (globalThis as any).equicord?.users?.friend?.(userId);
    return (known && nameOf(known)) || fallback;
}

export function toast(text: string, kind: "info" | "success" | "warning" | "danger" | "critical" = "info"): void {
    try {
        showToast?.(text, kind);
    } catch (e) {
        log.warn("AvatarHistory toast failed", e);
    }
}

export function redrawSettings(): void {
    try {
        (globalThis as any).equicord?.refreshSettingsTab?.();
    } catch { }
    try {
        (globalThis as any).equicord?.ui?.redraw?.();
    } catch { }
}

export function copyText(text: string, okMessage: string, failMessage: string): void {
    if (!copyToClipboard) {
        toast(failMessage, "critical");
        return;
    }
    try {
        const ok = copyToClipboard(text);
        if (ok === false) toast(failMessage, "critical");
        else toast(okMessage, "success");
    } catch (e) {
        log.warn("Clipboard copy failed", e);
        toast(failMessage, "critical");
    }
}


export function defaultAvatarUrl(userId: string): string {
    let index = 0;
    try {
        index = Number((BigInt(userId) >> 22n) % 6n);
    } catch {
        const tail = Number(userId.slice(-6));
        index = Number.isFinite(tail) ? (tail >> 2) % 6 : 0;
    }
    return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
}

export function avatarUrlForOverview(userId: string, size = 64): string {
    const known = resolveKnownUser(userId);
    if (known?.avatar) {
        return buildAvatarUrl(
            userId,
            known.avatar,
            known.avatar.startsWith("a_") ? "gif" : "png",
            size
        );
    }
    const latest = getHistory(userId)[0];
    if (latest) return imageSrcFor(userId, latest, recordCdnSize(latest, size));
    return defaultAvatarUrl(userId);
}

/** Local blob asset when cached, otherwise CDN URL + an optional background repair attempt. */

export function imageSrcFor(userId: string, rec: AvatarRecord, cdnSize: number, repair = true): string {
    if (hasLocalBlob(userId, rec)) {
        touchBlobPath(userId, rec);
        return blobAssetPath(userId, rec);
    }
    if (repair && !isImageUnavailable(userId, rec)) void ensureAvatarBlob(userId, rec);
    return avatarUrlForRecord(userId, rec, cdnSize);
}


export function historyStats(): { users: number; records: number; } {
    let records = 0;
    for (const entry of Object.values(history)) records += entry.records.length;
    return { users: Object.keys(history).length, records };
}

export function confirmResetHistory(): void {
    confirmAction({
        title: "Reset avatar history",
        body: "This erases the history of every user, including local image copies. It cannot be undone.",
        confirmText: "Reset",
        onConfirm() {
            void resetAndResync().catch(e => {
                log.warn("Reset avatar history: failed", e);
                toast("Failed to reset avatar history", "critical");
            });
        }
    });
}


export function formatMb(bytes: number): string {
    return (bytes / (1024 * 1024)).toFixed(bytes >= 100 * 1024 * 1024 ? 0 : 1);
}

export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "";
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 100 * 1024 ? 0 : 1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(bytes >= 100 * 1024 * 1024 ? 0 : 1)} MB`;
}
