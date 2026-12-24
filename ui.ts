/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { RestAPI } from "@api/RestAPI";
import { UserStore } from "@api/Stores";
import { copyToClipboard } from "@utils/clipboard";
import { log } from "@utils/Logger";
import { confirmAction, openModal } from "@utils/modal";
import { downloadToDownloads, showToast } from "@utils/native";

import {
    blobAssetPath,
    blobKeyFor,
    cachedBlobBytes,
    cachedBlobCount,
    cachedObjectPathCount,
    ensureAvatarBlob,
    hasLocalBlob,
    isImageUnavailable,
    objectUrlCacheLimit,
    cacheBudgetBytes,
    readBlobDataUrl,
    touchBlobPath
} from "./blobs";
import { avatarUrlForRecord, buildAvatarUrl, buildAvatarUrlFallbacks, recordCdnSize } from "./cdn";
import { bytesToDataUrl, fetchImageBytes } from "./image";
import { getFriendIds } from "./poll";
import { settings } from "./settings";
import {
    clearUserHistory,
    getHistory,
    history,
    isTracked,
    listTrackedUsers,
    removeRecord,
    setTracked,
    subscribeHistory
} from "./store";
import {
    captureUserFromStore,
    forgetAvatarEvidence,
    isFriend,
    rememberCurrentAvatar,
    resetAndResync,
    resolveKnownUser,
    shouldTrack,
    recordUserAvatar
} from "./tracking";
import { exportHistoryToFile, importHistoryFromFile } from "./transfer";
import { AvatarRecord, sameHash } from "./types";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PREVIEW_COUNT = 4;
const PREVIEW_THUMB_SIZE = 56;
const RAIL_THUMB_SIZE = 60;
const RAIL_SLOT_SIZE = 64;
const COPY_SIZE = 1024;
const THUMB_REQUEST_SIZE = 128;
const ZOOM_MIN = 1;
const ZOOM_MAX = 4;
// GPUI reports roughly 3 scroll units per wheel notch (opposite sign to the
// browser WheelEvent). The reference web lightbox uses exp(-deltaY * 0.0015)
// with ~120 px per notch: exp(0.18) ≈ 1.2x, so mirror that here as
// exp(+deltaY * 0.06).
const ZOOM_STEP_FACTOR = 0.06;
const WHEEL_DOUBLE_CLICK_MS = 320;

let openHandle: Equicord.CustomModalHandle | null = null;
let lightboxKeyHandler: ((key: string) => void) | null = null;

interface LightboxState {
    selectedHash: string | null;
    lastIndex: number;
    zoom: number;
    panX: number;
    panY: number;
    confirm: "delete" | "clear" | "set" | null;
    confirmHash: string | null;
    more: boolean;
    imageMenu: boolean;
    setting: boolean;
    railToken: number;
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function pad2(value: number): string {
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

function nameOf(user: any): string | undefined {
    return user?.global_name || user?.globalName || user?.username || undefined;
}

export function displayNameFor(userId: string, fallback = userId): string {
    const me = UserStore.getCurrentUser();
    if (me?.id === userId) return nameOf(me) ?? fallback;
    const known = resolveKnownUser(userId);
    return (known && nameOf(known)) || fallback;
}

function toast(text: string, kind: "info" | "success" | "warning" | "danger" | "critical" = "info"): void {
    try {
        showToast?.(text, kind);
    } catch (e) {
        log.warn("AvatarHistory toast failed", e);
    }
}

function redrawSettings(): void {
    try {
        (globalThis as any).equicord?.ui?.redraw?.();
    } catch { }
}

function copyText(text: string, okMessage: string, failMessage: string): void {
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

function copyUrlForRecord(userId: string, rec: AvatarRecord): string {
    return avatarUrlForRecord(userId, rec, recordCdnSize(rec, COPY_SIZE));
}

function defaultAvatarUrl(userId: string): string {
    let index = 0;
    try {
        index = Number((BigInt(userId) >> 22n) % 6n);
    } catch {
        const tail = Number(userId.slice(-6));
        index = Number.isFinite(tail) ? (tail >> 2) % 6 : 0;
    }
    return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
}

function avatarUrlForOverview(userId: string, size = 64): string {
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

/** Local blob asset when cached, otherwise CDN URL + a background repair attempt. */
function imageSrcFor(userId: string, rec: AvatarRecord, cdnSize: number): string {
    if (hasLocalBlob(userId, rec)) {
        touchBlobPath(userId, rec);
        return blobAssetPath(userId, rec);
    }
    if (!isImageUnavailable(userId, rec)) void ensureAvatarBlob(userId, rec);
    return avatarUrlForRecord(userId, rec, cdnSize);
}

function placeholderTexts(rec: AvatarRecord, scale: number): Equicord.UiNode[] {
    const date = new Date(rec.timestamp);
    const when = `${date.getDate()} ${MONTHS[date.getMonth()]}`;
    const year = String(date.getFullYear());
    const big = scale >= 200;
    const tiny = scale < 90;
    return [
        {
            type: "text",
            text: tiny ? when : "Invalid image",
            size: tiny ? 9 : big ? 30 : Math.max(7, Math.round(scale * 0.13)),
            weight: 600,
            color: "#d7e3db"
        },
        ...(tiny ? [] : [{
            type: "text",
            text: when,
            size: big ? 46 : Math.max(9, Math.round(scale * 0.17)),
            weight: 600,
            color: "#eef4f0"
        } as Equicord.UiNode]),
        ...(big ? [{
            type: "text",
            text: year,
            size: 28,
            color: "#b9c9c0"
        } as Equicord.UiNode] : [])
    ];
}

function placeholderTile(rec: AvatarRecord, size: number, radius: number): Equicord.UiNode {
    return {
        type: "stack",
        width: size,
        height: size,
        radius,
        background: "#456b58",
        align: "center",
        justify: "center",
        gap: 0,
        overflowHidden: true,
        children: placeholderTexts(rec, size)
    };
}

function placeholderStage(rec: AvatarRecord, stage: { max: number; }): Equicord.UiNode {
    return {
        type: "stack",
        fitSquare: stage,
        background: "#456b58",
        align: "center",
        justify: "center",
        gap: 4,
        action: "stage",
        rightAction: "image-menu",
        children: placeholderTexts(rec, 512)
    };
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

async function avatarDataUrl(userId: string, rec: AvatarRecord): Promise<string | null> {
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

async function applyAvatar(userId: string, rec: AvatarRecord): Promise<void> {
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

async function downloadAvatar(userId: string, rec: AvatarRecord): Promise<void> {
    const user = resolveKnownUser(userId);
    const username = user?.username ?? userId;
    const date = new Date(rec.timestamp);
    const filename = `avatar-${username}-${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}-${rec.hash}.${rec.format}`;
    try {
        if (!hasLocalBlob(userId, rec)) await ensureAvatarBlob(userId, rec).catch(() => false);
        if (hasLocalBlob(userId, rec)) {
            const hostBlobs = (globalThis as any).equicord?.blobs;
            if (hostBlobs?.saveToDownloads?.(blobKeyFor(userId, rec.hash, rec.format), filename)) return;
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
    } catch (e) {
        log.warn("Downloading avatar failed", e);
        toast("Failed to download avatar", "critical");
    }
}

function resolveSelection(userId: string, state: LightboxState): { list: AvatarRecord[]; index: number; rec: AvatarRecord; } | null {
    const list = getHistory(userId);
    if (!list.length) return null;
    let index = state.selectedHash == null
        ? -1
        : list.findIndex(r => sameHash(r.hash, state.selectedHash!));
    if (index === -1) index = clamp(state.lastIndex, 0, list.length - 1);
    state.lastIndex = index;
    state.selectedHash = list[index].hash;
    return { list, index, rec: list[index] };
}

function stageConfig(hasNav: boolean): { max: number; marginX: number; marginY: number; } {
    return { max: 768, marginX: hasNav ? 180 : 48, marginY: 300 };
}

function menuRow(label: string, action: string | null, danger = false, muted = false): Equicord.UiNode {
    return {
        type: "row",
        gap: 8,
        align: "center",
        paddingX: 8,
        paddingY: 8,
        radius: 6,
        ...(action ? { action, hoverBackground: "#ffffff12" } : {}),
        children: [
            {
                type: "text",
                text: label,
                size: 14,
                weight: 500,
                color: danger ? "#f23f43" : muted ? "muted" : "text"
            }
        ]
    };
}

function confirmBar(
    text: string,
    okLabel: string,
    okAction: string,
    okVariant: "primary" | "danger",
    busy = false,
    busyLabel = okLabel
): Equicord.UiNode {
    return {
        type: "row",
        absolute: true,
        left: 0,
        right: 0,
        bottom: 124,
        justify: "center",
        align: "center",
        children: [
            {
                type: "row",
                gap: 10,
                align: "center",
                paddingY: 8,
                paddingX: 12,
                radius: 12,
                border: true,
                borderColor: "#ffffff24",
                background: "#111214eb",
                action: "noop",
                children: [
                    { type: "text", text, size: 13, weight: 500, color: "muted" },
                    {
                        type: "button",
                        id: "avh-confirm-ok",
                        label: busy ? busyLabel : okLabel,
                        variant: okVariant,
                        size: "small",
                        action: okAction,
                        disabled: busy
                    },
                    {
                        type: "button",
                        id: "avh-confirm-cancel",
                        label: "Cancel",
                        variant: "secondary",
                        size: "small",
                        action: "confirm-cancel",
                        disabled: busy
                    }
                ]
            }
        ]
    };
}

function buildLightboxBody(userId: string, state: LightboxState): Equicord.UiNode {
    const resolved = resolveSelection(userId, state);
    if (!resolved) {
        return {
            type: "stack",
            gap: 8,
            children: [{ type: "text", text: "No avatar records for this user." }]
        };
    }

    const { list, index, rec } = resolved;
    const count = list.length;
    const hasNav = count > 1;
    const stage = stageConfig(hasNav);
    const isSelf = UserStore.getCurrentUser()?.id === userId;
    const tracked = isTracked(userId);
    const autoFriend = !isSelf && settings.store.trackFriends && isFriend(userId);
    const trackingDisabled = isSelf || autoFriend;
    const trackLabel = isSelf
        ? settings.store.trackSelf ? "Tracked automatically (you)" : "Self tracking disabled in settings"
        : autoFriend
            ? "Tracked automatically (friend)"
            : tracked ? "Stop tracking changes" : "Track avatar changes";

    const imageUrl = imageSrcFor(userId, rec, recordCdnSize(rec, COPY_SIZE));
    const stageUnavailable = isImageUnavailable(userId, rec);
    const dateMeta = `${formatDateTime(rec.timestamp)}${rec.width > 0 && rec.height > 0 ? ` · ${rec.width}×${rec.height}` : ""}`;

    const toolbarButtons: Equicord.UiNode[] = [];
    if (isSelf) {
        toolbarButtons.push({
            type: "button",
            id: "avh-set",
            label: "",
            icon: "icons/PencilSparkle.svg",
            tooltip: "Set as avatar",
            color: "muted",
            hoverColor: "#ffffff",
            boxSize: 44,
            iconSize: 24,
            radius: 12,
            action: "set",
            disabled: state.setting
        });
    }
    toolbarButtons.push(
        {
            type: "button",
            id: "avh-download",
            label: "",
            icon: "icons/CloudDownload.svg",
            tooltip: "Download",
            color: "muted",
            hoverColor: "#ffffff",
            boxSize: 44,
            iconSize: 24,
            radius: 12,
            action: "download"
        },
        {
            type: "button",
            id: "avh-copy",
            label: "",
            icon: "icons/Copy.svg",
            tooltip: "Copy URL",
            color: "muted",
            hoverColor: "#ffffff",
            boxSize: 44,
            iconSize: 24,
            radius: 12,
            action: "copy"
        },
        {
            type: "button",
            id: "avh-delete",
            label: "",
            icon: "icons/Trash.svg",
            tooltip: "Delete",
            color: "#f23f43",
            hoverColor: "#f23f43",
            hoverBackground: "#f23f4333",
            boxSize: 44,
            iconSize: 24,
            radius: 12,
            action: "delete"
        },
        {
            type: "button",
            id: "avh-more",
            label: "",
            icon: "icons/Settings.svg",
            tooltip: "More",
            color: "muted",
            hoverColor: "#ffffff",
            boxSize: 44,
            iconSize: 24,
            radius: 12,
            action: "more",
            active: state.more
        }
    );

    const children: Equicord.UiNode[] = [
        {
            type: "stack",
            absolute: true,
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            background: "#00000000",
            action: "backdrop",
            children: []
        },
        {
            type: "row",
            absolute: true,
            top: 20,
            left: 20,
            gap: 10,
            align: "center",
            paddingY: 8,
            paddingX: 14,
            radius: 1000,
            border: true,
            borderColor: "#ffffff1a",
            background: "#0000008c",
            action: "noop",
            children: [
                {
                    type: "row",
                    gap: 8,
                    align: "center",
                    children: [
                        {
                            type: "text",
                            text: `${index + 1} of ${count}`,
                            size: 13,
                            weight: 700,
                            color: "muted"
                        },
                        {
                            type: "text",
                            text: `${Math.round(state.zoom * 100)}%`,
                            size: 13,
                            weight: 700,
                            color: "muted"
                        }
                    ]
                },
                { type: "divider", vertical: true, height: 14 },
                {
                    type: "text",
                    text: dateMeta,
                    size: 13,
                    weight: 500,
                    color: "muted"
                }
            ]
        },
        {
            type: "row",
            absolute: true,
            top: 0,
            right: 0,
            bottom: 252,
            left: 0,
            gap: 14,
            padding: 24,
            align: "center",
            justify: "center",
            children: [
                ...(hasNav ? [{
                    type: "button",
                    id: "avh-prev",
                    label: "",
                    icon: "icons/ArrowSmallLeft.svg",
                    tooltip: "Previous (←)",
                    color: "#ffffffcc",
                    hoverColor: "#ffffff",
                    boxSize: 44,
                    iconSize: 16,
                    radius: 22,
                    action: "prev"
                } as Equicord.UiNode] : []),
                {
                    type: "stack",
                    fitSquare: stage,
                    radius: 16,
                    overflowHidden: true,
                    background: "#00000000",
                    align: "center",
                    justify: "center",
                    children: [
                        stageUnavailable
                            ? placeholderStage(rec, stage)
                            : {
                                type: "image",
                                src: imageUrl,
                                size: 360,
                                radius: 0,
                                fitSquare: stage,
                                scale: state.zoom,
                                panX: state.panX,
                                panY: state.panY,
                                action: "stage",
                                rightAction: "image-menu"
                            }
                    ]
                },
                ...(hasNav ? [{
                    type: "button",
                    id: "avh-next",
                    label: "",
                    icon: "icons/ArrowSmallRight.svg",
                    tooltip: "Next (→)",
                    color: "#ffffffcc",
                    hoverColor: "#ffffff",
                    boxSize: 44,
                    iconSize: 16,
                    radius: 22,
                    action: "next"
                } as Equicord.UiNode] : [])
            ]
        },
        {
            type: "row",
            absolute: true,
            left: 0,
            right: 0,
            bottom: 24,
            justify: "center",
            align: "center",
            children: [
                {
                    type: "row",
                    gap: 6,
                    align: "center",
                    padding: 8,
                    radius: 18,
                    border: true,
                    borderColor: "#ffffff1f",
                    background: "#0000009e",
                    action: "noop",
                    children: toolbarButtons
                }
            ]
        }
    ];

    if (state.more) {
        children.push({
            type: "row",
            absolute: true,
            left: 0,
            right: 0,
            bottom: 82,
            justify: "center",
            children: [
                {
                    type: "stack",
                    width: 230,
                    padding: 8,
                    gap: 2,
                    radius: 12,
                    border: true,
                    borderColor: "#ffffff1f",
                    background: "#111214fa",
                    action: "noop",
                    children: [
                        {
                            type: "stack",
                            paddingX: 8,
                            paddingY: 4,
                            children: [
                                { type: "text", text: "MANAGE", size: 11, weight: 700, color: "muted" }
                            ]
                        },
                        menuRow("Remember current avatar", "remember"),
                        menuRow(trackLabel, trackingDisabled ? null : "toggle-track", false, trackingDisabled),
                        { type: "divider" },
                        menuRow("Clear history for this user", "clear-user", true)
                    ]
                }
            ]
        });
    }

    if (state.imageMenu) {
        const rows: Equicord.UiNode[] = [];
        if (isSelf) rows.push(menuRow("Set as avatar", "set"));
        rows.push(
            menuRow("Download", "download"),
            menuRow("Copy URL", "copy"),
            menuRow("Delete", "delete", true)
        );
        children.push({
            type: "row",
            absolute: true,
            left: 0,
            right: 0,
            bottom: 82,
            justify: "center",
            children: [
                {
                    type: "stack",
                    width: 230,
                    padding: 8,
                    gap: 2,
                    radius: 12,
                    border: true,
                    borderColor: "#ffffff1f",
                    background: "#111214fa",
                    action: "noop",
                    children: rows
                }
            ]
        });
    }

    if (!state.confirm && count > 0) {
        const thumbNode = (record: AvatarRecord, i: number): Equicord.UiNode => {
            const active = i === index;
            const unavailable = isImageUnavailable(userId, record);
            const imageChild: Equicord.UiNode = unavailable
                ? placeholderTile(record, RAIL_THUMB_SIZE, 10)
                : {
                    type: "image",
                    src: imageSrcFor(userId, record, recordCdnSize(record, THUMB_REQUEST_SIZE)),
                    width: RAIL_THUMB_SIZE,
                    height: RAIL_THUMB_SIZE,
                    flexShrink: 0,
                    size: RAIL_THUMB_SIZE,
                    radius: 12
                };
            return {
                type: "stack",
                width: RAIL_SLOT_SIZE,
                height: RAIL_SLOT_SIZE,
                flexShrink: 0,
                radius: 12,
                overflowHidden: true,
                background: "#00000040",
                border: active,
                borderWidth: active ? 2 : 0,
                borderColor: "#ffffff",
                align: "center",
                justify: "center",
                hoverBackground: "#ffffff12",
                children: [
                    imageChild,
                    {
                        type: "stack",
                        absolute: true,
                        top: 0,
                        right: 0,
                        bottom: 0,
                        left: 0,
                        action: `select:${i}`,
                        children: []
                    }
                ]
            };
        };
        const spacer: Equicord.UiNode = {
            type: "stack",
            width: "calc(50vw - 42px)",
            height: 1,
            flexShrink: 0,
            children: []
        };
        const railChildren: Equicord.UiNode[] = [
            spacer,
            ...list.map((record, i) => thumbNode(record, i)),
            spacer
        ];
        children.push({
            type: "stack",
            absolute: true,
            left: 0,
            right: 0,
            bottom: 100,
            height: 96,
            overflowHidden: true,
            action: "noop",
            children: [
                {
                    type: "scroll",
                    id: `avh-rail-${state.railToken}`,
                    horizontal: true,
                    width: "100vw",
                    height: 96,
                    gap: 10,
                    paddingY: 16,
                    scrollOffset: index * (RAIL_SLOT_SIZE + 10),
                    children: railChildren
                }
            ]
        });
    }

    if (state.confirm === "delete") {
        children.push(confirmBar("Delete this avatar?", "Delete", "delete-confirm", "danger"));
    } else if (state.confirm === "clear") {
        children.push(confirmBar("Clear all history for this user?", "Clear", "clear-confirm", "danger"));
    } else if (state.confirm === "set") {
        children.push(confirmBar(
            "Set this avatar on your Discord profile?",
            "Set avatar",
            "set-confirm",
            "danger",
            state.setting,
            "Setting…"
        ));
    }

    if (state.setting) {
        children.push({
            type: "row",
            absolute: true,
            left: 0,
            right: 0,
            bottom: 258,
            justify: "center",
            children: [
                {
                    type: "row",
                    gap: 10,
                    align: "center",
                    paddingY: 14,
                    paddingX: 22,
                    radius: 12,
                    border: true,
                    borderColor: "#ffffff1f",
                    background: "#000000b3",
                    children: [
                        { type: "icon", icon: "icons/CloudUpload.svg", size: 18, color: "brand" },
                        { type: "text", text: "Setting avatar…", size: 15, weight: 600, color: "muted" }
                    ]
                }
            ]
        });
    }

    return {
        type: "stack",
        width: "100vw",
        height: "100vh",
        background: "#00000099",
        gap: 0,
        stage,
        children
    };
}

export function openAvatarHistoryModal(userId: string, startIndex = 0): void {
    if (!userId) return;
    if (shouldTrack(userId)) captureUserFromStore(userId);
    const initial = getHistory(userId);
    if (!initial.length) {
        toast("No avatar history for this user yet", "info");
        return;
    }

    closeAvatarHistoryModal();

    const start = clamp(startIndex, 0, initial.length - 1);
    const state: LightboxState = {
        selectedHash: initial[start]?.hash ?? null,
        lastIndex: start,
        zoom: ZOOM_MIN,
        panX: 0,
        panY: 0,
        confirm: null,
        confirmHash: null,
        more: false,
        imageMenu: false,
        setting: false,
        railToken: 0
    };
    let lastStageClick = 0;
    let lastActionAt = 0;
    let closed = false;
    let unsubscribe: (() => void) | null = null;
    let handle: Equicord.CustomModalHandle | null = null;

    const cleanup = (): void => {
        if (closed) return;
        closed = true;
        unsubscribe?.();
        unsubscribe = null;
        if (openHandle === handle) openHandle = null;
        if (lightboxKeyHandler === keyHandler) lightboxKeyHandler = null;
        handle = null;
    };

    const keyHandler = (key: string): void => {
        if (!handle) return;
        if (state.more || state.imageMenu) {
            if (key === "escape") {
                state.more = false;
                state.imageMenu = false;
                refresh();
            }
            return;
        }
        if (key === "escape") {
            handle.close();
            return;
        }
        if (key !== "left" && key !== "right" && key !== "arrowleft" && key !== "arrowright") return;
        const resolved = resolveSelection(userId, state);
        if (!resolved) return;
        const dir = key === "left" || key === "arrowleft" ? -1 : 1;
        select(resolved.index + dir, true);
    };

    const refresh = (): void => {
        if (!handle) return;
        const previousHash = state.selectedHash;
        const resolved = resolveSelection(userId, state);
        if (!resolved) {
            handle.close();
            return;
        }
        if (previousHash && !sameHash(previousHash, resolved.rec.hash)) {
            resetZoom();
            if (state.confirm === "delete" || state.confirm === "set") {
                state.confirm = null;
                state.confirmHash = null;
            }
        }
        handle.update({ body: buildLightboxBody(userId, state) });
    };

    const resetZoom = (): void => {
        state.zoom = ZOOM_MIN;
        state.panX = 0;
        state.panY = 0;
    };

    const applyZoom = (target: number, anchorX = 0, anchorY = 0): void => {
        const next = clamp(target, ZOOM_MIN, ZOOM_MAX);
        if (Math.abs(next - state.zoom) < 0.001) return;
        if (next <= ZOOM_MIN + 0.001) {
            resetZoom();
            return;
        }
        const ratio = next / state.zoom;
        const limit = (next - 1) / 2;
        state.panX = clamp(ratio * state.panX + anchorX * (1 - ratio), -limit, limit);
        state.panY = clamp(ratio * state.panY + anchorY * (1 - ratio), -limit, limit);
        state.zoom = next;
    };

    const select = (nextIndex: number, wrap = false): void => {
        const list = getHistory(userId);
        if (!list.length) return;
        const next = wrap
            ? (nextIndex + list.length) % list.length
            : clamp(nextIndex, 0, list.length - 1);
        state.selectedHash = list[next].hash;
        state.lastIndex = next;
        lastStageClick = 0;
        resetZoom();
        state.confirm = null;
        state.confirmHash = null;
        state.more = false;
        state.imageMenu = false;
        state.railToken++;
        refresh();
    };

    const currentRec = (): AvatarRecord | null => {
        const resolved = resolveSelection(userId, state);
        return resolved?.rec ?? null;
    };

    const confirmRec = (): AvatarRecord | null => {
        if (!state.confirmHash) return null;
        return getHistory(userId).find(r => sameHash(r.hash, state.confirmHash!)) ?? null;
    };

    handle = openModal({
        title: `Avatar history — ${displayNameFor(userId)}`,
        size: "xl",
        overlay: true,
        body: buildLightboxBody(userId, state),
        footer: [],
        onAction(action: string, value?: string) {
            const current = handle;
            if (!current) return;
            if (action === "noop") {
                lastActionAt = Date.now();
                return;
            }
            if (action === "backdrop") {
                // GPUI sends the same mouse-up to overlapping hitboxes, so a
                // click on a rail thumb/menu row also reaches the full-screen
                // backdrop right after the real action. Ignore that echo.
                if (Date.now() - lastActionAt < 350) return;
                if (state.more || state.imageMenu) {
                    state.more = false;
                    state.imageMenu = false;
                    refresh();
                    return;
                }
                current.close();
                return;
            }
            lastActionAt = Date.now();
            if (action === "key") {
                keyHandler(String(value ?? "").toLowerCase());
                return;
            }
            if (action === "prev" || action === "next") {
                const resolved = resolveSelection(userId, state);
                if (!resolved) return;
                select(resolved.index + (action === "prev" ? -1 : 1), true);
                return;
            }
            if (action.startsWith("select:")) {
                if (state.confirm) return;
                const index = Number(action.slice(7));
                if (Number.isInteger(index)) select(index);
                return;
            }
            if (action === "wheel") {
                const parts = String(value ?? "").split(",").map(Number);
                const [, deltaY, anchorX, anchorY] = parts;
                if (!Number.isFinite(deltaY)) return;
                const factor = Math.exp(deltaY * ZOOM_STEP_FACTOR);
                applyZoom(state.zoom * factor, Number.isFinite(anchorX) ? anchorX : 0, Number.isFinite(anchorY) ? anchorY : 0);
                refresh();
                return;
            }
            if (action === "stage") {
                const now = Date.now();
                if (now - lastStageClick <= WHEEL_DOUBLE_CLICK_MS) {
                    if (state.zoom > ZOOM_MIN) resetZoom();
                    else applyZoom(2, 0, 0);
                    refresh();
                    lastStageClick = 0;
                } else {
                    lastStageClick = now;
                }
                return;
            }
            if (action === "more") {
                state.more = !state.more;
                state.imageMenu = false;
                state.confirm = null;
                state.confirmHash = null;
                refresh();
                return;
            }
            if (action === "image-menu") {
                state.imageMenu = true;
                state.more = false;
                state.confirm = null;
                state.confirmHash = null;
                refresh();
                return;
            }
            if (action === "copy") {
                if (state.imageMenu || state.more) {
                    state.imageMenu = false;
                    state.more = false;
                    refresh();
                }
                const rec = currentRec();
                if (!rec) return;
                copyText(copyUrlForRecord(userId, rec), "Avatar URL copied", "Failed to copy avatar URL");
                return;
            }
            if (action === "download") {
                if (state.imageMenu || state.more) {
                    state.imageMenu = false;
                    state.more = false;
                    refresh();
                }
                const rec = currentRec();
                if (rec) void downloadAvatar(userId, rec);
                return;
            }
            if (action === "delete") {
                if (state.imageMenu || state.more) {
                    state.imageMenu = false;
                    state.more = false;
                }
                const rec = currentRec();
                if (!rec) return;
                state.confirm = "delete";
                state.confirmHash = rec.hash;
                state.more = false;
                refresh();
                return;
            }
            if (action === "clear-user") {
                if (state.imageMenu || state.more) {
                    state.imageMenu = false;
                    state.more = false;
                }
                state.confirm = "clear";
                state.confirmHash = null;
                state.more = false;
                refresh();
                return;
            }
            if (action === "set") {
                if (state.imageMenu || state.more) {
                    state.imageMenu = false;
                    state.more = false;
                }
                const rec = currentRec();
                if (!rec) return;
                state.confirm = "set";
                state.confirmHash = rec.hash;
                state.more = false;
                refresh();
                return;
            }
            if (action === "confirm-cancel") {
                state.confirm = null;
                state.confirmHash = null;
                refresh();
                return;
            }
            if (action === "delete-confirm") {
                const rec = confirmRec();
                state.confirm = null;
                state.confirmHash = null;
                if (!rec) {
                    refresh();
                    return;
                }
                void (async () => {
                    try {
                        if (await removeRecord(userId, rec)) {
                            forgetAvatarEvidence(userId, rec.hash);
                            toast("Avatar deleted", "success");
                        }
                    } catch (e) {
                        log.warn("Deleting avatar record failed", e);
                        toast("Failed to delete avatar", "critical");
                    }
                    const after = getHistory(userId);
                    if (!after.length) {
                        current.close();
                        return;
                    }
                    if (!after.some(r => sameHash(r.hash, rec.hash))) {
                        state.selectedHash = after[Math.min(state.lastIndex, after.length - 1)].hash;
                        resetZoom();
                    }
                    refresh();
                })();
                return;
            }
            if (action === "clear-confirm") {
                state.confirm = null;
                state.confirmHash = null;
                void (async () => {
                    try {
                        await clearUserHistory(userId);
                        forgetAvatarEvidence(userId);
                        toast("History cleared", "success");
                    } catch (e) {
                        log.warn("Clearing history failed", e);
                        toast("Failed to clear history", "critical");
                    }
                    refresh();
                })();
                return;
            }
            if (action === "set-confirm") {
                const rec = confirmRec();
                if (!rec || state.setting) return;
                state.confirm = null;
                state.confirmHash = null;
                state.setting = true;
                refresh();
                void (async () => {
                    try {
                        await applyAvatar(userId, rec);
                    } finally {
                        state.setting = false;
                        refresh();
                    }
                })();
                return;
            }
            if (action === "remember") {
                if (state.imageMenu || state.more) {
                    state.imageMenu = false;
                    state.more = false;
                }
                state.more = false;
                refresh();
                void rememberCurrentAvatar(userId)
                    .then(saved => {
                        if (saved) toast("Avatar saved", "success");
                        else toast("No avatar to save", "critical");
                    })
                    .catch(e => {
                        log.warn("Remember current avatar: failed", e);
                        toast("Failed to remember avatar", "critical");
                    });
                return;
            }
            if (action === "toggle-track") {
                if (state.imageMenu || state.more) {
                    state.imageMenu = false;
                    state.more = false;
                }
                const self = UserStore.getCurrentUser()?.id === userId;
                const auto = !self && settings.store.trackFriends && isFriend(userId);
                if (self || auto) return;
                const next = !isTracked(userId);
                void setTracked(userId, next).catch(e => {
                    log.warn("Failed to update tracking", userId, e);
                    toast("Failed to update tracking", "critical");
                }).finally(() => refresh());
            }
        },
        onClose() {
            cleanup();
        }
    });

    if (!handle.native) {
        cleanup();
        toast("Could not open the avatar history window", "warning");
        return;
    }
    openHandle = handle;
    lightboxKeyHandler = keyHandler;
    unsubscribe = subscribeHistory(refresh);
    refresh();
}

export function closeAvatarHistoryModal(): void {
    const handle = openHandle;
    if (!handle) return;
    openHandle = null;
    lightboxKeyHandler = null;
    try {
        handle.close();
    } catch (e) {
        log.warn("Closing avatar history modal failed", e);
    }
}

export function handleLightboxKey(key: string): void {
    lightboxKeyHandler?.(key.toLowerCase());
}

export function renderProfileSection({ userId }: Equicord.ProfileSectionProps): Equicord.UiNode | null {
    if (typeof userId !== "string" || !userId) return null;
    if (shouldTrack(userId)) captureUserFromStore(userId);
    const recs = getHistory(userId);
    if (!recs.length) return null;
    const count = recs.length;
    const thumbs: Equicord.UiNode[] = recs.slice(0, PREVIEW_COUNT).map((rec, index) => ({
        type: "stack",
        width: PREVIEW_THUMB_SIZE,
        height: PREVIEW_THUMB_SIZE,
        flexShrink: 0,
        radius: 12,
        overflowHidden: true,
        background: "#00000040",
        action: `open:${userId}:${index}`,
        children: [
            isImageUnavailable(userId, rec)
                ? placeholderTile(rec, PREVIEW_THUMB_SIZE, 10)
                : {
                    type: "image",
                    src: imageSrcFor(userId, rec, recordCdnSize(rec, THUMB_REQUEST_SIZE)),
                    width: PREVIEW_THUMB_SIZE,
                    height: PREVIEW_THUMB_SIZE,
                    flexShrink: 0,
                    size: PREVIEW_THUMB_SIZE,
                    radius: 12
                }
        ]
    }));
    return {
        type: "stack",
        width: "100%",
        gap: 8,
        children: [
            {
                type: "row",
                width: "100%",
                gap: 8,
                align: "center",
                padding: 4,
                action: `open:${userId}:0`,
                children: [
                    { type: "text", text: "AVATAR HISTORY", size: 14, weight: 700, color: "muted" },
                    { type: "text", text: `${count} ${count === 1 ? "change" : "changes"}`, size: 12, color: "muted" },
                    { type: "icon", icon: "icons/ArrowSmallRight.svg", size: 14, color: "muted" }
                ]
            },
            { type: "row", width: "100%", gap: 8, wrap: true, children: thumbs }
        ]
    };
}

export function handleExtensionClick(payload: Equicord.UiClickEvent | undefined): void {
    if (!payload || payload.slot !== "profile_section" || payload.owner !== "AvatarHistory" || payload.id !== "avatarHistory") return;
    const action = String(payload.action ?? "");
    if (action.startsWith("open:")) {
        const rest = action.slice(5);
        let userId = rest || payload.userId || "";
        let start = 0;
        const separator = rest.lastIndexOf(":");
        if (separator > 0) {
            const maybeId = rest.slice(0, separator);
            const index = Number(rest.slice(separator + 1));
            if (/^\d+$/.test(maybeId) && Number.isInteger(index) && index >= 0) {
                userId = maybeId;
                start = index;
            }
        }
        if (userId) openAvatarHistoryModal(userId, start);
        return;
    }
    if (action === "open" && payload.userId) openAvatarHistoryModal(payload.userId);
}

interface OverviewEntry {
    id: string;
    name: string;
    source: "self" | "friend" | "manual";
}

function overviewEntries(): OverviewEntry[] {
    const self = UserStore.getCurrentUser();
    const ids = new Set<string>();
    for (const id of listTrackedUsers()) ids.add(id);
    if (settings.store.trackFriends) {
        for (const id of getFriendIds()) ids.add(id);
    }
    if (self && settings.store.trackSelf) ids.add(self.id);
    const entries: OverviewEntry[] = [...ids].map(id => {
        const source = self && id === self.id
            ? "self"
            : settings.store.trackFriends && isFriend(id)
                ? "friend"
                : "manual";
        const name = source === "self"
            ? nameOf(self) ?? "Unknown user"
            : displayNameFor(id, "Unknown user");
        return { id, name, source };
    });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return entries;
}

function sourceBadge(source: "self" | "friend" | "manual"): Equicord.UiNode {
    const text = source === "self" ? "YOU" : source === "friend" ? "FRIEND" : "MANUAL";
    const color = source === "self" ? "#a5b0ff" : source === "friend" ? "#65bd82" : "#faa61a";
    const bg = source === "self" ? "#5865f233" : source === "friend" ? "#3ba55c2e" : "#faa61a29";
    return { type: "badge", text, color, bg };
}

export function renderTrackedOverview(): Equicord.UiNode {
    const entries = overviewEntries();
    const children: Equicord.UiNode[] = [
        {
            type: "row",
            gap: 8,
            align: "center",
            children: [
                { type: "text", text: "Tracked users", size: 15, weight: 600 },
                { type: "badge", text: String(entries.length), color: "muted", bg: "#ffffff1a" }
            ]
        }
    ];

    if (!entries.length) {
        children.push({
            type: "text",
            text: "Nothing tracked yet — enable a toggle above or use right-click → \"Track avatar changes\".",
            size: 13,
            color: "muted"
        });
        return { type: "stack", gap: 8, children };
    }

    const rows: Equicord.UiNode[] = entries.map(entry => {
        const right: Equicord.UiNode[] = [sourceBadge(entry.source)];
        if (entry.source === "manual") {
            right.push({
                type: "button",
                id: `avh-overview-untrack-${entry.id}`,
                label: "",
                icon: "icons/Trash.svg",
                tooltip: "Remove from tracking",
                color: "muted",
                hoverColor: "danger",
                action: `untrack:${entry.id}`
            });
        }
        return {
            type: "row",
            gap: 8,
            align: "center",
            justify: "between",
            paddingX: 6,
            paddingY: 4,
            radius: 8,
            hover: true,
            hoverBackground: "#ffffff0d",
            children: [
                {
                    type: "row",
                    gap: 8,
                    align: "center",
                    flexGrow: 1,
                    children: [
                        {
                            type: "image",
                            src: avatarUrlForOverview(entry.id, 64),
                            size: 28,
                            radius: 14
                        },
                        {
                            type: "stack",
                            gap: 2,
                            flexGrow: 1,
                            children: [
                                {
                                    type: "text",
                                    text: entry.name,
                                    size: 13,
                                    weight: 500,
                                    flexGrow: 1,
                                    width: "100%",
                                    overflowHidden: true
                                },
                                {
                                    type: "row",
                                    gap: 4,
                                    align: "center",
                                    paddingX: 6,
                                    paddingY: 1,
                                    radius: 6,
                                    background: "#ffffff1a",
                                    hover: true,
                                    hoverBackground: "#ffffff2e",
                                    action: `copy-id:${entry.id}`,
                                    children: [
                                        { type: "icon", icon: "icons/Copy.svg", size: 11, color: "muted" },
                                        { type: "text", text: entry.id, size: 11, color: "muted" }
                                    ]
                                }
                            ]
                        }
                    ]
                },
                { type: "row", gap: 4, align: "center", children: right }
            ]
        };
    });

    children.push({
        type: "scroll",
        id: "avh-tracked-list",
        maxHeight: 260,
        gap: 4,
        children: rows
    });
    return { type: "stack", gap: 8, children };
}

export function handleTrackedOverviewAction(action: string): void {
    if (action.startsWith("copy-id:")) {
        const userId = action.slice(8);
        if (userId) copyText(userId, "User ID copied", "Failed to copy user ID");
        return;
    }
    if (action.startsWith("untrack:")) {
        const userId = action.slice(8);
        if (!userId) return;
        void setTracked(userId, false).then(() => {
            redrawSettings();
        }).catch(e => {
            log.warn("Failed to untrack user", userId, e);
            toast("Failed to update tracking", "critical");
        });
    }
}

let transferBusy: "export" | "import" | null = null;

function formatMb(bytes: number): string {
    return (bytes / (1024 * 1024)).toFixed(bytes >= 100 * 1024 * 1024 ? 0 : 1);
}

export function renderTransfer(): Equicord.UiNode {
    const stats = historyStats();
    const copies = cachedBlobCount();
    const used = cachedBlobBytes();
    const budgetMb = Math.round(cacheBudgetBytes() / (1024 * 1024));
    const overBudget = budgetMb > 0 && used > budgetMb * 1024 * 1024;
    const objectUrls = cachedObjectPathCount();
    const objectUrlLimit = objectUrlCacheLimit();
    return {
        type: "stack",
        gap: 8,
        children: [
            {
                type: "row",
                gap: 8,
                wrap: true,
                children: [
                    {
                        type: "button",
                        id: "avh-transfer-export",
                        label: transferBusy === "export" ? "Exporting…" : "Export all history (JSON)",
                        variant: "secondary",
                        action: "export",
                        disabled: transferBusy !== null
                    },
                    {
                        type: "button",
                        id: "avh-transfer-import",
                        label: "Import (JSON)",
                        variant: "secondary",
                        action: "import",
                        disabled: transferBusy !== null
                    }
                ]
            },
            {
                type: "stack",
                gap: 3,
                padding: 8,
                paddingX: 10,
                radius: 8,
                background: "#ffffff0d",
                children: [
                    {
                        type: "text",
                        text: `History: ${stats.records} avatar${stats.records === 1 ? "" : "s"} for ${stats.users} user${stats.users === 1 ? "" : "s"}`,
                        size: 12
                    },
                    {
                        type: "text",
                        text: `Local copies: ${copies} · ${formatMb(used)} MB of ${budgetMb} MB budget${overBudget ? " — over budget, new copies are skipped" : ""}`,
                        size: 12,
                        color: overBudget ? "danger" : "muted"
                    },
                    {
                        type: "text",
                        text: `Object URLs: ${objectUrls} of ${objectUrlLimit} cached`,
                        size: 12,
                        color: "muted"
                    }
                ]
            }
        ]
    };
}

async function runExport(): Promise<void> {
    if (transferBusy) return;
    transferBusy = "export";
    redrawSettings();
    try {
        await exportHistoryToFile();
    } catch (e) {
        log.warn("Export avatar history failed", e);
        toast("Failed to export avatar history", "critical");
    } finally {
        transferBusy = null;
        redrawSettings();
    }
}

async function runImport(): Promise<void> {
    if (transferBusy) return;
    transferBusy = "import";
    redrawSettings();
    try {
        const count = await importHistoryFromFile();
        if (count === null) return;
        toast(
            count > 0 ? `Imported ${count} record${count === 1 ? "" : "s"}` : "No new records in file",
            count > 0 ? "success" : "info"
        );
    } catch (e) {
        log.warn("Import avatar history failed", e);
        const reason = e instanceof Error ? e.message : "";
        toast(reason ? `Failed to import: ${reason}` : "Failed to import avatar history", "critical");
    } finally {
        transferBusy = null;
        redrawSettings();
    }
}

export function handleTransferAction(action: string): void {
    if (action === "export") {
        void runExport();
        return;
    }
    if (action === "import") {
        void runImport();
    }
}
