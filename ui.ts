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

import { avatarUrlForRecord, buildAvatarUrlFallbacks, recordCdnSize } from "./cdn";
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
    recordUserAvatar,
    rememberCurrentAvatar,
    resetAndResync,
    resolveKnownUser,
    shouldTrack,
} from "./tracking";
import { exportHistoryToFile, importHistoryFromFile } from "./transfer";
import { AvatarRecord, sameHash } from "./types";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PREVIEW_COUNT = 4;
const PREVIEW_THUMB_SIZE = 56;
const RAIL_THUMB_SIZE = 64;
const STAGE_FRAME_SIZE = 400;
const STAGE_IMAGE_BASE = 360;
const COPY_SIZE = 1024;
const THUMB_REQUEST_SIZE = 128;
const ZOOM_MIN = 1;
const ZOOM_MAX = 4;
const ZOOM_STEP = 0.5;

let openHandle: Equicord.CustomModalHandle | null = null;
let lightboxKeyHandler: ((key: string) => void) | null = null;

interface LightboxState {
    selectedHash: string | null;
    lastIndex: number;
    zoom: number;
    confirm: "delete" | "clear" | "set" | null;
    confirmHash: string | null;
    more: boolean;
    setting: boolean;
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

export function historyStats(): { users: number; records: number; } {
    let users = 0;
    let records = 0;
    for (const entry of Object.values(history)) {
        if (!entry.records.length) continue;
        users++;
        records += entry.records.length;
    }
    return { users, records };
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
        if (body && typeof body.id === "string" && typeof body.avatar === "string") {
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
    if (!downloadToDownloads) {
        toast("Failed to download avatar", "critical");
        return;
    }
    const user = resolveKnownUser(userId);
    const username = user?.username ?? userId;
    const date = new Date(rec.timestamp);
    const filename = `avatar-${username}-${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}-${rec.hash}.${rec.format}`;
    try {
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
    if (index === -1) index = Math.min(Math.max(0, state.lastIndex), list.length - 1);
    state.lastIndex = index;
    state.selectedHash = list[index].hash;
    return { list, index, rec: list[index] };
}

function confirmBar(
    text: string,
    okLabel: string,
    okAction: string,
    cancelAction: string,
    okVariant: "primary" | "danger",
    busy = false,
    busyLabel = okLabel
): Equicord.UiNode {
    return {
        type: "row",
        gap: 10,
        align: "center",
        justify: "between",
        padding: 10,
        paddingX: 12,
        radius: 10,
        border: true,
        borderColor: "#f23f4359",
        background: "#f23f431f",
        children: [
            {
                type: "row",
                gap: 8,
                align: "center",
                flexGrow: 1,
                children: [
                    { type: "icon", icon: "icons/Warning.svg", size: 16, color: "danger" },
                    { type: "text", text, size: 12, color: "danger", flexGrow: 1 }
                ]
            },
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
                action: cancelAction,
                disabled: busy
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
            children: [{ type: "text", text: "No avatar records for this user.", size: 14, color: "muted" }]
        };
    }
    const { list, index, rec } = resolved;
    const count = list.length;
    const isSelf = UserStore.getCurrentUser()?.id === userId;
    const tracked = isTracked(userId);
    const autoFriend = !isSelf && settings.store.trackFriends && isFriend(userId);
    const trackingDisabled = isSelf || autoFriend;
    const trackLabel = isSelf
        ? settings.store.trackSelf ? "Tracked automatically (you)" : "Self tracking disabled in settings"
        : autoFriend
            ? "Tracked automatically (friend)"
            : tracked ? "Stop tracking changes" : "Track avatar changes";

    const stageUrl = avatarUrlForRecord(userId, rec, recordCdnSize(rec, COPY_SIZE));
    const imageSize = Math.round(STAGE_IMAGE_BASE * state.zoom);
    const dateMeta = `${formatDateTime(rec.timestamp)}${rec.width > 0 && rec.height > 0 ? ` · ${rec.width}×${rec.height}` : ""}`;

    const controls: Equicord.UiNode[] = [];
    if (isSelf) {
        controls.push({
            type: "button",
            id: "avh-set",
            label: "",
            icon: "icons/PencilSparkle.svg",
            variant: "secondary",
            size: "small",
            action: "set",
            disabled: state.setting
        });
    }
    controls.push(
        {
            type: "button",
            id: "avh-download",
            label: "",
            icon: "icons/Download.svg",
            variant: "secondary",
            size: "small",
            action: "download"
        },
        {
            type: "button",
            id: "avh-copy",
            label: "",
            icon: "icons/Copy.svg",
            variant: "secondary",
            size: "small",
            action: "copy"
        },
        {
            type: "button",
            id: "avh-delete",
            label: "",
            icon: "icons/Trash.svg",
            variant: "danger_secondary",
            size: "small",
            action: "delete"
        },
        {
            type: "button",
            id: "avh-more",
            label: "",
            icon: "icons/Settings.svg",
            variant: "secondary",
            size: "small",
            action: "more",
            active: state.more
        }
    );

    const thumbs: Equicord.UiNode[] = list.map((record, i) => ({
        type: "row",
        gap: 0,
        padding: 3,
        radius: 10,
        active: i === index,
        activeBackground: "#5865f240",
        ...(state.confirm ? {} : { action: `select:${i}` }),
        children: [
            {
                type: "image",
                src: avatarUrlForRecord(userId, record, recordCdnSize(record, THUMB_REQUEST_SIZE)),
                size: RAIL_THUMB_SIZE,
                radius: 8
            }
        ]
    }));

    const bodyChildren: Equicord.UiNode[] = [
        {
            type: "row",
            gap: 8,
            align: "center",
            justify: "between",
            padding: 8,
            paddingX: 10,
            radius: 10,
            background: "#ffffff0d",
            children: [
                {
                    type: "row",
                    gap: 8,
                    align: "center",
                    children: [
                        { type: "icon", icon: "icons/Clock.svg", size: 13, color: "muted" },
                        { type: "text", text: `${index + 1} of ${count}`, size: 12, weight: 600 },
                        { type: "text", text: dateMeta, size: 12, color: "muted" }
                    ]
                },
                {
                    type: "row",
                    gap: 4,
                    align: "center",
                    children: [
                        {
                            type: "button",
                            id: "avh-zoom-out",
                            label: "−",
                            variant: "secondary",
                            size: "small",
                            action: "zoom-out",
                            disabled: state.zoom <= ZOOM_MIN
                        },
                        {
                            type: "button",
                            id: "avh-zoom-reset",
                            label: `${Math.round(state.zoom * 100)}%`,
                            variant: "secondary",
                            size: "small",
                            action: "zoom-reset"
                        },
                        {
                            type: "button",
                            id: "avh-zoom-in",
                            label: "+",
                            variant: "secondary",
                            size: "small",
                            action: "zoom-in",
                            disabled: state.zoom >= ZOOM_MAX
                        }
                    ]
                }
            ]
        },
        {
            type: "row",
            gap: 12,
            align: "center",
            justify: "center",
            children: [
                {
                    type: "button",
                    id: "avh-prev",
                    label: "",
                    icon: "icons/ChevronSmallLeft.svg",
                    variant: "secondary",
                    size: "small",
                    action: "prev",
                    disabled: count <= 1
                },
                {
                    type: "stack",
                    width: STAGE_FRAME_SIZE,
                    height: STAGE_FRAME_SIZE,
                    padding: 12,
                    radius: 18,
                    border: true,
                    borderColor: "#ffffff1a",
                    background: "#0000004d",
                    align: "center",
                    justify: "center",
                    overflowHidden: true,
                    children: [
                        { type: "image", src: stageUrl, size: imageSize, radius: 14 }
                    ]
                },
                {
                    type: "button",
                    id: "avh-next",
                    label: "",
                    icon: "icons/ChevronSmallRight.svg",
                    variant: "secondary",
                    size: "small",
                    action: "next",
                    disabled: count <= 1
                }
            ]
        },
        {
            type: "row",
            gap: 6,
            align: "center",
            justify: "center",
            children: controls
        }
    ];

    if (state.more) {
        bodyChildren.push({
            type: "card",
            padding: 8,
            gap: 6,
            bordered: true,
            children: [
                {
                    type: "stack",
                    gap: 6,
                    children: [
                        {
                            type: "button",
                            id: "avh-remember",
                            label: "Remember current avatar",
                            icon: "icons/Clock.svg",
                            variant: "secondary",
                            size: "small",
                            action: "remember"
                        },
                        {
                            type: "button",
                            id: "avh-track",
                            label: trackLabel,
                            icon: "icons/UserSquare.svg",
                            variant: "secondary",
                            size: "small",
                            action: "toggle-track",
                            disabled: trackingDisabled
                        },
                        {
                            type: "button",
                            id: "avh-clear-user",
                            label: "Clear history for this user",
                            icon: "icons/Trash.svg",
                            variant: "danger_secondary",
                            size: "small",
                            action: "clear-user"
                        }
                    ]
                }
            ]
        });
    }

    if (state.confirm === "delete") {
        bodyChildren.push(confirmBar("Delete this avatar?", "Delete", "delete-confirm", "confirm-cancel", "danger"));
    } else if (state.confirm === "clear") {
        bodyChildren.push(confirmBar("Clear all history for this user?", "Clear", "clear-confirm", "confirm-cancel", "danger"));
    } else if (state.confirm === "set") {
        bodyChildren.push(confirmBar("Set this avatar on your Discord profile?", "Set avatar", "set-confirm", "confirm-cancel", "primary", state.setting, "Setting…"));
    }

    if (state.setting) {
        bodyChildren.push({
            type: "row",
            gap: 8,
            align: "center",
            justify: "center",
            children: [
                { type: "icon", icon: "icons/CloudUpload.svg", size: 14, color: "brand" },
                { type: "text", text: "Setting avatar…", size: 12, color: "muted" }
            ]
        });
    }

    bodyChildren.push({
        type: "scroll",
        id: "avh-rail",
        horizontal: true,
        height: 86,
        padding: 4,
        gap: 8,
        children: thumbs
    });

    return { type: "stack", gap: 12, children: bodyChildren };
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

    const state: LightboxState = {
        selectedHash: initial[Math.min(Math.max(0, startIndex), initial.length - 1)]?.hash ?? null,
        lastIndex: Math.min(Math.max(0, startIndex), initial.length - 1),
        zoom: 1,
        confirm: null,
        confirmHash: null,
        more: false,
        setting: false
    };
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
        const resolved = resolveSelection(userId, state);
        if (!resolved) {
            handle.close();
            return;
        }
        handle.update({ body: buildLightboxBody(userId, state) });
    };

    const select = (nextIndex: number, wrap = false): void => {
        const list = getHistory(userId);
        if (!list.length) return;
        const next = wrap
            ? (nextIndex + list.length) % list.length
            : Math.min(Math.max(0, nextIndex), list.length - 1);
        state.selectedHash = list[next].hash;
        state.lastIndex = next;
        state.zoom = 1;
        state.confirm = null;
        state.confirmHash = null;
        state.more = false;
        refresh();
    };

    const currentRec = () => {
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
        body: buildLightboxBody(userId, state),
        footer: [
            { id: "avh-footer-close", label: "Close", variant: "secondary", action: "close" }
        ],
        onAction(action: string) {
            const current = handle;
            if (!current) return;
            if (action === "close") {
                current.close();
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
            if (action === "zoom-in") {
                state.zoom = Math.min(ZOOM_MAX, state.zoom + ZOOM_STEP);
                refresh();
                return;
            }
            if (action === "zoom-out") {
                state.zoom = Math.max(ZOOM_MIN, state.zoom - ZOOM_STEP);
                refresh();
                return;
            }
            if (action === "zoom-reset") {
                state.zoom = ZOOM_MIN;
                refresh();
                return;
            }
            if (action === "more") {
                state.more = !state.more;
                state.confirm = null;
                state.confirmHash = null;
                refresh();
                return;
            }
            if (action === "copy") {
                const rec = currentRec();
                if (!rec) return;
                copyText(copyUrlForRecord(userId, rec), "Avatar URL copied", "Failed to copy avatar URL");
                return;
            }
            if (action === "download") {
                const rec = currentRec();
                if (rec) void downloadAvatar(userId, rec);
                return;
            }
            if (action === "delete") {
                const rec = currentRec();
                if (!rec) return;
                state.confirm = "delete";
                state.confirmHash = rec.hash;
                state.more = false;
                refresh();
                return;
            }
            if (action === "clear-user") {
                state.confirm = "clear";
                state.confirmHash = null;
                state.more = false;
                refresh();
                return;
            }
            if (action === "set") {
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

export function handleLightboxKey(key: string): void {
    lightboxKeyHandler?.(key.toLowerCase());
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

export function renderProfileSection({ userId }: Equicord.ProfileSectionProps): Equicord.UiNode | null {
    if (typeof userId !== "string" || !userId) return null;
    if (shouldTrack(userId)) captureUserFromStore(userId);
    const recs = getHistory(userId);
    if (!recs.length) return null;
    const count = recs.length;
    const thumbs: Equicord.UiNode[] = recs.slice(0, PREVIEW_COUNT).map((rec, index) => ({
        type: "row",
        gap: 0,
        padding: 2,
        radius: 12,
        action: `open:${userId}:${index}`,
        children: [
            {
                type: "image",
                src: avatarUrlForRecord(userId, rec, recordCdnSize(rec, THUMB_REQUEST_SIZE)),
                size: PREVIEW_THUMB_SIZE,
                radius: 10
            }
        ]
    }));
    return {
        type: "card",
        padding: 10,
        gap: 8,
        bordered: true,
        children: [
            {
                type: "row",
                gap: 6,
                justify: "between",
                align: "center",
                action: `open:${userId}:0`,
                children: [
                    { type: "text", text: "Avatar history", size: 14, weight: 700, flexGrow: 1 },
                    { type: "text", text: `${count} ${count === 1 ? "change" : "changes"}`, size: 12, color: "muted" },
                    { type: "icon", icon: "icons/ChevronSmallRight.svg", size: 14, color: "muted" }
                ]
            },
            { type: "row", gap: 6, children: thumbs }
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
    if (settings.store.trackFriends) {
        for (const id of getFriendIds()) ids.add(id);
    }
    for (const id of listTrackedUsers()) ids.add(id);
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

export function renderTrackedOverview(): Equicord.UiNode {
    const entries = overviewEntries();
    const children: Equicord.UiNode[] = [
        {
            type: "row",
            gap: 8,
            align: "center",
            children: [
                { type: "text", text: "Tracked users", size: 14, weight: 700 },
                { type: "badge", text: String(entries.length), color: "muted" }
            ]
        }
    ];

    if (!entries.length) {
        children.push({
            type: "text",
            text: "Nothing tracked yet — enable a toggle above or use right-click → \"Track avatar changes\".",
            size: 12,
            color: "muted"
        });
        return { type: "stack", gap: 8, children };
    }

    const rows: Equicord.UiNode[] = entries.map(entry => {
        const known = resolveKnownUser(entry.id);
        const latest = getHistory(entry.id)[0];
        const avatarUrl = known?.avatar
            ? `https://cdn.discordapp.com/avatars/${entry.id}/${known.avatar}.${known.avatar.startsWith("a_") ? "gif" : "png"}?size=64`
            : latest
                ? avatarUrlForRecord(entry.id, latest, recordCdnSize(latest, 64))
                : null;
        const right: Equicord.UiNode[] = [
            {
                type: "badge",
                text: entry.source === "self" ? "you" : entry.source === "friend" ? "friend" : "manual",
                color: "muted",
                bg: entry.source === "self" ? "#5865f22e" : undefined
            }
        ];
        if (entry.source === "manual") {
            right.push({
                type: "button",
                id: `avh-overview-untrack-${entry.id}`,
                label: "",
                icon: "icons/Trash.svg",
                size: "small",
                variant: "danger_secondary",
                action: `untrack:${entry.id}`
            });
        }
        return {
            type: "row",
            gap: 8,
            align: "center",
            justify: "between",
            children: [
                {
                    type: "row",
                    gap: 8,
                    align: "center",
                    flexGrow: 1,
                    children: [
                        avatarUrl
                            ? { type: "image", src: avatarUrl, size: 32, radius: 16 }
                            : { type: "icon", icon: "icons/UserClock.svg", size: 18, color: "muted" },
                        {
                            type: "stack",
                            gap: 2,
                            children: [
                                { type: "text", text: entry.name, size: 13, weight: 500 },
                                {
                                    type: "row",
                                    gap: 4,
                                    align: "center",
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
    children.push({ type: "card", padding: 10, gap: 6, bordered: true, children: rows });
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
        void setTracked(userId, false).catch(e => {
            log.warn("Failed to untrack user", userId, e);
            toast("Failed to update tracking", "critical");
        });
    }
}

export function renderTransfer(): Equicord.UiNode {
    const stats = historyStats();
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
                        label: "Export all history (JSON)",
                        icon: "icons/Download.svg",
                        variant: "secondary",
                        action: "export"
                    },
                    {
                        type: "button",
                        id: "avh-transfer-import",
                        label: "Import (JSON)",
                        icon: "icons/CloudUpload.svg",
                        variant: "secondary",
                        action: "import"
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
                        text: "Local image copies and object URLs are not stored by this Equicord-2 build",
                        size: 11,
                        color: "muted"
                    }
                ]
            }
        ]
    };
}

async function runExport(): Promise<void> {
    try {
        const saved = await exportHistoryToFile();
        if (!saved) toast("Failed to export avatar history", "critical");
    } catch (e) {
        log.warn("Export avatar history failed", e);
        toast("Failed to export avatar history", "critical");
    }
}

async function runImport(): Promise<void> {
    try {
        const count = await importHistoryFromFile();
        if (count === null) return;
        toast(
            count > 0 ? `Imported ${count} new record${count === 1 ? "" : "s"}` : "No new records in file",
            count > 0 ? "success" : "info"
        );
    } catch (e) {
        log.warn("Import avatar history failed", e);
        const reason = e instanceof Error ? e.message : "";
        toast(reason ? `Failed to import: ${reason}` : "Failed to import avatar history", "critical");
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
