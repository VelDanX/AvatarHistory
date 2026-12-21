/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { copyToClipboard } from "@utils/clipboard";
import { log } from "@utils/Logger";
import { confirmAction, openModal } from "@utils/modal";
import { downloadToDownloads, openExternal, showToast } from "@utils/native";
import { UserStore } from "@api/Stores";

import { avatarUrlForRecord } from "./cdn";
import { getFriendIds } from "./poll";
import { settings } from "./settings";
import {
    getHistory,
    history,
    listTrackedUsers,
    removeRecord,
    setTracked,
    subscribeHistory
} from "./store";
import {
    captureUserFromStore,
    isRestUnavailable,
    resetAndResync,
    resolveKnownUser,
    shouldTrack,
    syncRecentNow
} from "./tracking";
import { exportHistoryToFile, importHistoryFromFile } from "./transfer";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const OVERVIEW_LIMIT = 12;
const AVATAR_PREVIEW_SIZE = 384;
const AVATAR_MODAL_SIZE = 512;
const AVATAR_THUMB_SIZE = 128;
const AVATAR_COPY_SIZE = 1024;

let openHandle: Equicord.CustomModalHandle | null = null;

function pad2(value: number): string {
    return value < 10 ? `0${value}` : String(value);
}

export function formatDateTime(timestamp: number): string {
    const date = new Date(timestamp);
    const offsetMinutes = -date.getTimezoneOffset();
    const sign = offsetMinutes >= 0 ? "+" : "-";
    const abs = Math.abs(offsetMinutes);
    return `${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}, `
        + `${pad2(date.getHours())}:${pad2(date.getMinutes())} (UTC${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)})`;
}

export function formatShortDate(timestamp: number): string {
    const date = new Date(timestamp);
    return `${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}`;
}

function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function nameOf(user: any): string | undefined {
    return user?.global_name || user?.globalName || user?.username || undefined;
}

export function displayNameFor(userId: string): string {
    const me = UserStore.getCurrentUser();
    if (me?.id === userId) return nameOf(me) ?? userId;
    const known = resolveKnownUser(userId);
    return (known && nameOf(known)) || userId;
}

function toast(text: string, kind: "info" | "success" | "warning" | "danger" | "critical" = "info"): void {
    try {
        showToast?.(text, kind);
    } catch (e) {
        log.warn("AvatarHistory toast failed", e);
    }
}

function copyText(text: string, okMessage: string): void {
    if (!copyToClipboard) {
        toast("Clipboard is not available on this platform", "warning");
        return;
    }
    try {
        const ok = copyToClipboard(text);
        if (ok === false) toast("Could not copy to clipboard", "danger");
        else toast(okMessage, "success");
    } catch (e) {
        log.warn("Clipboard copy failed", e);
        toast("Could not copy to clipboard", "danger");
    }
}

export function copyCurrentAvatarUrl(userId: string): void {
    const recs = getHistory(userId);
    if (!recs.length) {
        toast("No avatar history for this user yet", "info");
        return;
    }
    copyText(avatarUrlForRecord(userId, recs[0], AVATAR_COPY_SIZE), "Copied avatar URL");
}

export function historyStats(): { users: number; records: number } {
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
    const result = confirmAction({
        title: "Reset avatar history",
        body: "This erases the history of every user, including records captured for friends and tracked users. It cannot be undone.",
        confirmText: "Reset",
        onConfirm() {
            void resetAndResync().catch(e => {
                log.warn("Reset avatar history: failed", e);
                toast("Failed to reset avatar history", "danger");
            });
        }
    });
    if (!result.native) {
        toast("Confirmation dialog is not available on this platform", "warning");
    }
}

function buildHistoryBody(userId: string, getSelection: () => number, isConfirmingDelete: () => boolean): Equicord.UiNode {
    const list = getHistory(userId);
    if (!list.length) {
        return {
            type: "stack",
            gap: 8,
            children: [
                { type: "text", text: "No avatar records for this user.", size: 14, color: "muted" }
            ]
        };
    }
    const selected = Math.min(Math.max(0, getSelection()), list.length - 1);
    const rec = list[selected];
    const confirming = isConfirmingDelete();
    const mainUrl = avatarUrlForRecord(userId, rec, AVATAR_MODAL_SIZE);
    const name = displayNameFor(userId);
    const isSelf = UserStore.getCurrentUser()?.id === userId;

    const headerBadges: Equicord.UiNode[] = [
        { type: "badge", text: rec.format.toUpperCase(), color: "text", bg: "#5865f238" }
    ];
    if (rec.width > 0 && rec.height > 0) {
        headerBadges.push({ type: "badge", text: `${rec.width}×${rec.height}`, color: "muted" });
    }
    if (rec.avatarId) {
        headerBadges.push({ type: "badge", text: "Archived", color: "brand", bg: "#5865f233" });
    }

    const metaBits: string[] = [];
    if (rec.width > 0 && rec.height > 0) metaBits.push(`${rec.width}×${rec.height}`);
    if (rec.size > 0) metaBits.push(formatBytes(rec.size));

    const controls: Equicord.UiNode[] = [
        {
            type: "button",
            id: "avh-prev",
            label: "Previous",
            icon: "icons/ChevronSmallLeft.svg",
            variant: "secondary",
            size: "small",
            action: "prev",
            disabled: selected === 0
        },
        {
            type: "button",
            id: "avh-next",
            label: "Next",
            icon: "icons/ChevronSmallRight.svg",
            variant: "secondary",
            size: "small",
            action: "next",
            disabled: selected >= list.length - 1
        },
        {
            type: "button",
            id: "avh-copy",
            label: "Copy URL",
            icon: "icons/Copy.svg",
            variant: "secondary",
            size: "small",
            action: "copy"
        },
        {
            type: "button",
            id: "avh-open",
            label: "Open",
            icon: "icons/LinkExternalSmall.svg",
            variant: "secondary",
            size: "small",
            action: "open"
        },
        {
            type: "button",
            id: "avh-download",
            label: "Download",
            icon: "icons/Download.svg",
            variant: "secondary",
            size: "small",
            action: "download"
        },
        {
            type: "button",
            id: "avh-delete",
            label: confirming ? "Confirm delete" : "Delete",
            icon: "icons/Trash.svg",
            variant: confirming ? "danger" : "danger_secondary",
            size: "small",
            action: confirming ? "delete-confirm" : "delete"
        }
    ];

    const detailChips: Equicord.UiNode[] = [
        {
            type: "row",
            gap: 6,
            align: "center",
            padding: 6,
            paddingX: 8,
            radius: 8,
            background: "#ffffff0d",
            children: [
                { type: "icon", icon: "icons/Image.svg", size: 12, color: "muted" },
                { type: "text", text: `Hash ${rec.hash}`, size: 11, color: "muted" }
            ]
        }
    ];
    if (rec.avatarId) {
        detailChips.push({
            type: "row",
            gap: 6,
            align: "center",
            padding: 6,
            paddingX: 8,
            radius: 8,
            background: "#ffffff0d",
            children: [
                { type: "icon", icon: "icons/ImageFile.svg", size: 12, color: "muted" },
                { type: "text", text: `Archived id ${rec.avatarId}`, size: 11, color: "muted" }
            ]
        });
    }
    if (metaBits.length) {
        detailChips.push({
            type: "row",
            gap: 6,
            align: "center",
            padding: 6,
            paddingX: 8,
            radius: 8,
            background: "#ffffff0d",
            children: [
                { type: "icon", icon: "icons/Images.svg", size: 12, color: "muted" },
                { type: "text", text: metaBits.join(" · "), size: 11, color: "muted" }
            ]
        });
    }

    const confirmBar: Equicord.UiNode = {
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
                    {
                        type: "text",
                        text: list.length === 1
                            ? "Delete this avatar? It is the last record for this user."
                            : "Delete this avatar from history?",
                        size: 12,
                        color: "danger",
                        flexGrow: 1
                    }
                ]
            },
            {
                type: "button",
                id: "avh-delete-cancel",
                label: "Cancel",
                variant: "secondary",
                size: "small",
                action: "delete-cancel"
            }
        ]
    };

    const cardChildren: Equicord.UiNode[] = [
        {
            type: "stack",
            padding: 12,
            radius: 18,
            border: true,
            borderColor: "#ffffff1a",
            background: "#0000004d",
            align: "center",
            justify: "center",
            children: [
                { type: "image", src: mainUrl, size: AVATAR_PREVIEW_SIZE, radius: 14 }
            ]
        },
        { type: "row", gap: 8, align: "center", justify: "center", wrap: true, children: controls },
        ...(confirming ? [confirmBar] : []),
        {
            type: "row",
            gap: 6,
            align: "center",
            justify: "center",
            wrap: true,
            children: detailChips
        }
    ];

    const thumbs: Equicord.UiNode[] = list.map((record, index) => ({
        type: "row",
        gap: 0,
        padding: 3,
        radius: 10,
        active: index === selected,
        activeBackground: "#5865f240",
        action: `select:${index}`,
        children: [
            { type: "image", src: avatarUrlForRecord(userId, record, AVATAR_THUMB_SIZE), size: 68, radius: 8 }
        ]
    }));

    return {
        type: "stack",
        gap: 12,
        children: [
            {
                type: "row",
                gap: 12,
                padding: 2,
                align: "center",
                justify: "between",
                children: [
                    {
                        type: "row",
                        gap: 12,
                        align: "center",
                        children: [
                            { type: "avatar", userId, name, size: 44 },
                            {
                                type: "stack",
                                gap: 3,
                                children: [
                                    {
                                        type: "row",
                                        gap: 6,
                                        align: "center",
                                        children: [
                                            { type: "text", text: name, size: 17, weight: 700 },
                                            ...(isSelf
                                                ? [{ type: "badge", text: "You", color: "brand", bg: "#5865f22e" } as Equicord.UiNode]
                                                : [])
                                        ]
                                    },
                                    {
                                        type: "row",
                                        gap: 6,
                                        align: "center",
                                        children: [
                                            { type: "icon", icon: "icons/Clock.svg", size: 13, color: "muted" },
                                            {
                                                type: "text",
                                                text: `${selected + 1} of ${list.length} · ${formatDateTime(rec.timestamp)}`,
                                                size: 12,
                                                color: "muted"
                                            }
                                        ]
                                    }
                                ]
                            }
                        ]
                    },
                    { type: "row", gap: 6, align: "center", wrap: true, children: headerBadges }
                ]
            },
            { type: "card", padding: 12, gap: 12, children: cardChildren },
            {
                type: "row",
                gap: 8,
                align: "center",
                justify: "between",
                children: [
                    {
                        type: "row",
                        gap: 6,
                        align: "center",
                        children: [
                            { type: "icon", icon: "icons/Images.svg", size: 14, color: "muted" },
                            { type: "text", text: "All saved avatars", size: 13, weight: 600 }
                        ]
                    },
                    { type: "badge", text: `${list.length} saved`, color: "muted" }
                ]
            },
            {
                type: "scroll",
                id: "avh-rail",
                horizontal: true,
                height: 92,
                padding: 4,
                gap: 8,
                children: thumbs
            }
        ]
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

    let selected = Math.min(Math.max(0, startIndex), initial.length - 1);
    let confirmingDelete = false;
    let closed = false;
    let unsubscribe: (() => void) | null = null;
    let handle: Equicord.CustomModalHandle | null = null;

    const cleanup = (): void => {
        if (closed) return;
        closed = true;
        unsubscribe?.();
        unsubscribe = null;
        if (openHandle === handle) openHandle = null;
        handle = null;
    };

    const refresh = (): void => {
        if (!handle) return;
        const list = getHistory(userId);
        if (!list.length) {
            selected = 0;
            confirmingDelete = false;
            handle.update({ body: buildHistoryBody(userId, () => selected, () => confirmingDelete) });
            return;
        }
        if (selected >= list.length) selected = list.length - 1;
        if (selected < 0) selected = 0;
        handle.update({ body: buildHistoryBody(userId, () => selected, () => confirmingDelete) });
    };

    handle = openModal({
        title: `Avatar history — ${displayNameFor(userId)}`,
        size: "xl",
        body: buildHistoryBody(userId, () => selected, () => confirmingDelete),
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
            if (action === "prev") {
                if (selected > 0) selected--;
                confirmingDelete = false;
                refresh();
                return;
            }
            if (action === "next") {
                const list = getHistory(userId);
                if (selected < list.length - 1) selected++;
                confirmingDelete = false;
                refresh();
                return;
            }
            if (action.startsWith("select:")) {
                const index = Number(action.slice(7));
                const list = getHistory(userId);
                if (Number.isInteger(index) && index >= 0 && index < list.length) {
                    selected = index;
                    confirmingDelete = false;
                    refresh();
                }
                return;
            }
            if (action === "copy") {
                const rec = getHistory(userId)[selected];
                if (rec) copyText(avatarUrlForRecord(userId, rec, AVATAR_COPY_SIZE), "Copied avatar URL");
                return;
            }
            if (action === "open") {
                const rec = getHistory(userId)[selected];
                if (!rec) return;
                if (!openExternal) {
                    toast("Opening links is not available on this platform", "warning");
                    return;
                }
                openExternal(avatarUrlForRecord(userId, rec, AVATAR_COPY_SIZE));
                return;
            }
            if (action === "download") {
                const rec = getHistory(userId)[selected];
                if (!rec) return;
                if (!downloadToDownloads) {
                    toast("Downloads are not available on this platform", "warning");
                    return;
                }
                const filename = `avatar-${userId}-${rec.hash.slice(0, 8)}.${rec.format}`;
                try {
                    const ok = downloadToDownloads(avatarUrlForRecord(userId, rec, AVATAR_COPY_SIZE), filename);
                    if (ok === false) toast("Could not download the avatar", "danger");
                } catch (e) {
                    log.warn("Downloading avatar failed", e);
                    toast("Could not download the avatar", "danger");
                }
                return;
            }
            if (action === "delete") {
                confirmingDelete = true;
                refresh();
                return;
            }
            if (action === "delete-cancel") {
                confirmingDelete = false;
                refresh();
                return;
            }
            if (action === "delete-confirm") {
                const rec = getHistory(userId)[selected];
                if (!rec) return;
                void (async () => {
                    try {
                        const removed = await removeRecord(userId, rec);
                        if (removed) toast("Avatar record deleted", "success");
                        else toast("The record was already removed", "info");
                    } catch (e) {
                        log.warn("Deleting avatar record failed", e);
                        toast("Failed to delete avatar record", "danger");
                    }
                    confirmingDelete = false;
                    const after = getHistory(userId);
                    if (!after.length) {
                        current.close();
                        return;
                    }
                    if (selected >= after.length) selected = after.length - 1;
                    refresh();
                })();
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
    unsubscribe = subscribeHistory(refresh);
    refresh();
}

export function closeAvatarHistoryModal(): void {
    const handle = openHandle;
    if (!handle) return;
    openHandle = null;
    try {
        handle.close();
    } catch (e) {
        log.warn("Closing avatar history modal failed", e);
    }
}

const PROFILE_PREVIEW_COUNT = 4;

export function renderProfileSection({ userId }: Equicord.ProfileSectionProps): Equicord.UiNode | null {
    if (typeof userId !== "string" || !userId) return null;
    if (shouldTrack(userId)) captureUserFromStore(userId);
    const recs = getHistory(userId);
    if (!recs.length) return null;
    const count = recs.length;
    const thumbs: Equicord.UiNode[] = recs.slice(0, PROFILE_PREVIEW_COUNT).map((rec, index) => ({
        type: "row",
        gap: 0,
        padding: 2,
        radius: 12,
        action: `open:${userId}:${index}`,
        children: [
            { type: "image", src: avatarUrlForRecord(userId, rec, 128), size: 56, radius: 10 }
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
                action: `open:${userId}:0`,
                children: [
                    {
                        type: "row",
                        gap: 6,
                        children: [
                            { type: "icon", icon: "icons/UserClock.svg", size: 15, color: "brand" },
                            { type: "text", text: "Avatar history", size: 13, weight: 700 },
                            {
                                type: "text",
                                text: `${count} ${count === 1 ? "change" : "changes"} · ${formatShortDate(recs[0].timestamp)}`,
                                size: 12,
                                color: "muted"
                            }
                        ]
                    },
                    { type: "icon", icon: "icons/ChevronSmallRight.svg", size: 14, color: "muted" }
                ]
            },
            { type: "row", gap: 6, wrap: true, children: thumbs },
            {
                type: "row",
                gap: 6,
                wrap: true,
                children: [
                    {
                        type: "button",
                        id: "avh-profile-open",
                        label: "Browse history",
                        icon: "icons/Clock.svg",
                        size: "small",
                        variant: "primary",
                        action: `open:${userId}:0`
                    },
                    {
                        type: "button",
                        id: "avh-profile-copy",
                        label: "Copy current URL",
                        icon: "icons/Copy.svg",
                        size: "small",
                        variant: "secondary",
                        action: `copy:${userId}`
                    }
                ]
            }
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
    if (action.startsWith("copy:")) {
        const userId = action.slice(5) || payload.userId;
        if (userId) copyCurrentAvatarUrl(userId);
        return;
    }
    if (action === "open" && payload.userId) openAvatarHistoryModal(payload.userId);
    else if (action === "copy" && payload.userId) copyCurrentAvatarUrl(payload.userId);
}

interface OverviewEntry {
    id: string;
    source: string;
    removable: boolean;
}

function overviewEntries(): OverviewEntry[] {
    const self = UserStore.getCurrentUser();
    const entries: OverviewEntry[] = [];
    const seen = new Set<string>();
    const add = (id: string | undefined, source: string, removable: boolean): void => {
        if (!id || seen.has(id)) return;
        seen.add(id);
        entries.push({ id, source, removable });
    };
    if (settings.store.trackSelf && self?.id) add(self.id, " · you", false);
    for (const id of listTrackedUsers()) add(id, "", self?.id !== id);
    if (settings.store.trackFriends) {
        for (const id of getFriendIds()) add(id, " · friend", false);
    }
    return entries;
}

export function renderTrackedOverview(): Equicord.UiNode {
    const stats = historyStats();
    const entries = overviewEntries();
    const children: Equicord.UiNode[] = [
        {
            type: "row",
            gap: 8,
            children: [
                { type: "icon", icon: "icons/UserClock.svg", size: 20, color: "brand" },
                {
                    type: "heading",
                    title: "Avatar history",
                    description: `${stats.users} user(s) with history, ${stats.records} avatar record(s) saved`
                }
            ]
        },
        {
            type: "text",
            text: `${listTrackedUsers().length} explicitly tracked user(s)`
                + `${settings.store.trackSelf ? " · tracking your own avatar" : ""}`
                + `${settings.store.trackFriends ? " · tracking friends" : ""}`,
            size: 12,
            color: "muted"
        }
    ];

    if (isRestUnavailable()) {
        children.push({
            type: "notice",
            color: "info",
            text: "Discord API (REST) is not available on this platform yet; background API re-checks and recent-avatar sync are disabled. Gateway events and profile capture still work."
        });
    }

    if (!entries.length) {
        children.push({
            type: "text",
            text: "No tracked users yet. Right-click a user and choose \"Track avatar changes\", or enable friend tracking below.",
            size: 12,
            color: "muted"
        });
        return { type: "stack", gap: 8, children };
    }

    const rows: Equicord.UiNode[] = [];
    for (const entry of entries.slice(0, OVERVIEW_LIMIT)) {
        const latest = getHistory(entry.id)[0];
        const rowChildren: Equicord.UiNode[] = [
            {
                type: "row",
                gap: 8,
                children: [
                    latest
                        ? { type: "image", src: avatarUrlForRecord(entry.id, latest, 64), size: 28, radius: 14 }
                        : { type: "icon", icon: "icons/UserClock.svg", size: 16, color: "muted" },
                    {
                        type: "stack",
                        gap: 2,
                        children: [
                            { type: "text", text: `${displayNameFor(entry.id)}${entry.source}`, size: 13, weight: 500 },
                            { type: "text", text: entry.id, size: 11, color: "muted" }
                        ]
                    }
                ]
            }
        ];
        const buttons: Equicord.UiNode[] = [
            {
                type: "button",
                id: `avh-overview-view-${entry.id}`,
                label: "View",
                icon: "icons/Images.svg",
                size: "small",
                variant: "secondary",
                action: `open:${entry.id}`
            }
        ];
        if (entry.removable) {
            buttons.push({
                type: "button",
                id: `avh-overview-untrack-${entry.id}`,
                label: "Remove",
                icon: "icons/Trash.svg",
                size: "small",
                variant: "danger_secondary",
                action: `untrack:${entry.id}`
            });
        }
        rows.push({
            type: "row",
            gap: 8,
            align: "center",
            justify: "between",
            children: [
                rowChildren[0],
                { type: "row", gap: 4, align: "center", children: buttons }
            ]
        });
    }
    if (entries.length > OVERVIEW_LIMIT) {
        rows.push({ type: "text", text: `+ ${entries.length - OVERVIEW_LIMIT} more tracked user(s)`, size: 12, color: "muted" });
    }
    children.push({ type: "card", padding: 10, gap: 6, bordered: true, children: rows });
    return { type: "stack", gap: 8, children };
}

export function handleTrackedOverviewAction(action: string): void {
    if (action.startsWith("open:")) {
        const userId = action.slice(5);
        if (userId) openAvatarHistoryModal(userId);
        return;
    }
    if (action.startsWith("untrack:")) {
        const userId = action.slice(8);
        if (!userId) return;
        void setTracked(userId, false)
            .then(() => toast("Stopped tracking avatar changes", "success"))
            .catch(e => {
                log.warn("Failed to untrack user", userId, e);
                toast("Failed to update tracking", "danger");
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
                children: [
                    { type: "icon", icon: "icons/CloudUpload.svg", size: 20, color: "brand" },
                    {
                        type: "heading",
                        title: "History transfer",
                        description: `${stats.users} user(s), ${stats.records} avatar record(s) stored locally`
                    }
                ]
            },
            {
                type: "text",
                text: "Exports keep avatar hashes, formats and dates in the same JSON shape as the web plugin. Local image copies are not stored by this Equicord-2 build; CDN checks use the host fetch when available.",
                size: 12,
                color: "muted"
            },
            {
                type: "row",
                gap: 8,
                wrap: true,
                children: [
                    {
                        type: "button",
                        id: "avh-transfer-export",
                        label: "Export history (JSON)",
                        icon: "icons/Download.svg",
                        variant: "primary",
                        action: "export"
                    },
                    {
                        type: "button",
                        id: "avh-transfer-import",
                        label: "Import history (JSON)",
                        icon: "icons/CloudUpload.svg",
                        action: "import"
                    },
                    {
                        type: "button",
                        id: "avh-transfer-sync",
                        label: "Sync recent avatars",
                        icon: "icons/Refresh.svg",
                        action: "sync"
                    },
                    {
                        type: "button",
                        id: "avh-transfer-reset",
                        label: "Reset all history",
                        icon: "icons/Trash.svg",
                        variant: "danger_secondary",
                        action: "reset"
                    }
                ]
            }
        ]
    };
}

async function runExport(): Promise<void> {
    try {
        const saved = await exportHistoryToFile();
        if (saved) toast("Avatar history exported", "success");
    } catch (e) {
        log.warn("Export avatar history failed", e);
        toast("Failed to export avatar history", "danger");
    }
}

async function runImport(): Promise<void> {
    try {
        const count = await importHistoryFromFile();
        if (count === null) return;
        toast(
            count > 0 ? `Imported ${count} avatar record(s)` : "No new avatar records to import",
            count > 0 ? "success" : "info"
        );
    } catch (e) {
        const message = e instanceof Error ? e.message : "unknown error";
        log.warn("Import avatar history failed", e);
        toast(`Import failed: ${message}`, "danger");
    }
}

export function handleTransferAction(action: string): void {
    if (action === "export") {
        void runExport();
        return;
    }
    if (action === "import") {
        void runImport();
        return;
    }
    if (action === "sync") {
        void syncRecentNow().catch(e => {
            log.warn("Sync recent avatars: failed", e);
            toast("Failed to sync recent avatars", "danger");
        });
        return;
    }
    if (action === "reset") {
        confirmResetHistory();
    }
}
