/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { log } from "@utils/Logger";
import { openModal } from "@utils/modal";

import { cacheBudgetBytes, cachedBlobBytes, cachedBlobCount, getHistory, hasLocalBlob, history, isImageUnavailable, removeRecord, sameHash } from "../store";
import { recordCdnSize } from "../cdnUrl";
import { forgetAvatarEvidence } from "../tracking";
import { placeholderTile } from "./avatarPlaceholder";
import { THUMB_REQUEST_SIZE, imageSrcFor, formatMb, redrawSettings, toast } from "./common";
import {
    GALLERY_BRAND,
    GALLERY_TILE_SIZE,
    GALLERY_TILE_SLOT,
    galleryEntries,
    gallerySelected,
    type GalleryEntry
} from "./galleryStore";
import { openAvatarGalleryViewer } from "./lightbox/Lightbox";
import { downloadAvatar } from "./lightbox/actions";

let galleryModalHandle: Equicord.CustomModalHandle | null = null;
let galleryLastActionAt = 0;
let galleryConfirmingDelete = false;
// The checkmark overlaps the tile's view area; GPUI delivers the same mouse-up
// to both, so the action that arrives right after its twin is an echo. Only
// the exact same avatar's twin is ignored — a quick click on another tile is
// a deliberate action.
let galleryLastClick: { action: "toggle" | "view"; key: string; at: number; } | null = null;

function galleryStorageInfo(entries: GalleryEntry[]): {
    used: number;
    budgetMb: number;
    pct: number;
    overBudget: boolean;
    copies: number;
    records: number;
    users: number;
} {
    const used = cachedBlobBytes();
    const budgetBytes = cacheBudgetBytes();
    const budgetMb = Math.round(budgetBytes / (1024 * 1024));
    const overBudget = budgetBytes > 0 && used > budgetBytes;
    const pct = budgetBytes > 0 ? Math.min(100, Math.max(0, (used / budgetBytes) * 100)) : 0;
    return {
        used,
        budgetMb,
        pct,
        overBudget,
        copies: cachedBlobCount(),
        records: entries.length,
        users: Object.keys(history).length
    };
}

export function galleryStorageNode(entries: GalleryEntry[]): Equicord.UiNode {
    const info = galleryStorageInfo(entries);
    return {
        type: "stack",
        width: "100%",
        gap: 4,
        paddingY: 8,
        paddingX: 10,
        radius: 8,
        background: "#ffffff0d",
        children: [
            {
                type: "row",
                width: "100%",
                gap: 8,
                align: "center",
                justify: "between",
                children: [
                    {
                        type: "text",
                        text: `Storage: ${formatMb(info.used)} MB of ${info.budgetMb} MB (${Math.round(info.pct)}%)`,
                        size: 12,
                        weight: 500,
                        color: info.overBudget ? "danger" : "text"
                    },
                    {
                        type: "text",
                        text: `${info.copies} local copies · ${info.records} records`,
                        size: 12,
                        color: "muted"
                    }
                ]
            },
            {
                type: "stack",
                width: "100%",
                height: 6,
                radius: 3,
                background: "#ffffff1a",
                overflowHidden: true,
                children: [
                    {
                        type: "stack",
                        width: `${info.pct}%`,
                        height: 6,
                        radius: 3,
                        background: info.overBudget ? "#f23f43" : GALLERY_BRAND,
                        children: []
                    }
                ]
            }
        ]
    };
}

function galleryTileNode(entry: GalleryEntry, viewable = false): Equicord.UiNode {
    const selected = gallerySelected.has(entry.key);
    const unavailable = isImageUnavailable(entry.userId, entry.rec);
    const imageChild: Equicord.UiNode = unavailable
        ? placeholderTile(entry.rec, GALLERY_TILE_SIZE, 10)
        : {
            type: "image",
            src: imageSrcFor(entry.userId, entry.rec, recordCdnSize(entry.rec, THUMB_REQUEST_SIZE), false),
            width: GALLERY_TILE_SIZE,
            height: GALLERY_TILE_SIZE,
            flexShrink: 0,
            size: GALLERY_TILE_SIZE,
            radius: 10
        };
    const markerSize = viewable ? 20 : 18;
    const marker: Equicord.UiNode = {
        type: "stack",
        absolute: true,
        top: 3,
        right: 3,
        width: markerSize,
        height: markerSize,
        radius: markerSize / 2,
        border: !selected,
        borderWidth: selected ? 0 : 1,
        borderColor: "#ffffffcc",
        background: selected ? GALLERY_BRAND : "#00000066",
        align: "center",
        justify: "center",
        ...(viewable ? {
            action: `gallery-toggle:${entry.key}`,
            hoverBackground: selected ? GALLERY_BRAND : "#00000099"
        } : {}),
        children: selected
            ? [{ type: "icon", icon: "icons/CheckmarkLargeBold.svg", size: 12, color: "#ffffff" }]
            : []
    };
    const content: Equicord.UiNode = viewable
        ? {
            type: "stack",
            width: GALLERY_TILE_SIZE,
            height: GALLERY_TILE_SIZE,
            align: "center",
            justify: "center",
            action: `gallery-view:${entry.key}`,
            hoverBackground: "#ffffff12",
            children: [imageChild]
        }
        : imageChild;
    return {
        type: "stack",
        width: GALLERY_TILE_SLOT,
        height: GALLERY_TILE_SLOT,
        flexShrink: 0,
        radius: 12,
        overflowHidden: true,
        background: "#00000000",
        border: selected,
        borderWidth: selected ? 2 : 0,
        borderColor: GALLERY_BRAND,
        align: "center",
        justify: "center",
        ...(viewable ? { hover: true, hoverBackground: "#ffffff12" } : { action: `gallery-toggle:${entry.key}`, hoverBackground: "#ffffff12" }),
        children: [content, marker]
    };
}

export function galleryGridNode(entries: GalleryEntry[], maxHeight: number, id: string, viewable = false): Equicord.UiNode {
    const row: Equicord.UiNode = {
        type: "row",
        width: "100%",
        gap: 8,
        wrap: true,
        align: "start",
        children: entries.map(entry => galleryTileNode(entry, viewable))
    };
    if (!maxHeight || maxHeight <= 0) return row;
    return {
        type: "scroll",
        id,
        maxHeight,
        gap: 8,
        children: [row]
    };
}

function galleryHeaderNode(entries: GalleryEntry[], modal: boolean): Equicord.UiNode {
    return {
        type: "row",
        width: "100%",
        gap: 8,
        align: "center",
        justify: "between",
        children: [
            {
                type: "row",
                gap: 8,
                align: "center",
                children: [
                    { type: "text", text: "Avatar gallery", size: modal ? 18 : 15, weight: 600, color: "muted" },
                    { type: "text", text: "· " + entries.length, size: 12, color: "muted" }
                ]
            },
            modal
                ? {
                    type: "button",
                    id: "avh-gallery-close",
                    label: "Close",
                    variant: "secondary",
                    action: "gallery-close"
                }
                : {
                    type: "button",
                    id: "avh-gallery-open",
                    label: "Open gallery",
                    variant: "secondary",
                    action: "gallery-open"
                }
        ]
    };
}

export function galleryToolbarNode(entries: GalleryEntry[]): Equicord.UiNode {
    const selectedCount = entries.filter(entry => gallerySelected.has(entry.key)).length;
    if (galleryConfirmingDelete && selectedCount > 0) {
        return {
            type: "row",
            gap: 8,
            wrap: true,
            align: "center",
            children: [
                {
                    type: "text",
                    text: `Delete ${selectedCount} avatar record${selectedCount === 1 ? "" : "s"} and local copies?`,
                    size: 13,
                    color: "muted"
                },
                {
                    type: "button",
                    id: "avh-gallery-delete-confirm",
                    label: "Delete",
                    variant: "danger",
                    action: "gallery-delete-confirm"
                },
                {
                    type: "button",
                    id: "avh-gallery-delete-cancel",
                    label: "Cancel",
                    variant: "secondary",
                    action: "gallery-delete-cancel"
                }
            ]
        };
    }
    return {
        type: "row",
        gap: 8,
        wrap: true,
        align: "center",
        children: [
            {
                type: "button",
                id: "avh-gallery-select-all",
                label: "Select all",
                variant: "secondary",
                action: "gallery-select-all",
                disabled: entries.length === 0 || selectedCount === entries.length
            },
            {
                type: "button",
                id: "avh-gallery-download-selected",
                label: `Download selected (${selectedCount})`,
                variant: "secondary",
                action: "gallery-download-selected",
                disabled: selectedCount === 0
            },
            {
                type: "button",
                id: "avh-gallery-clear",
                label: "Clear selection",
                variant: "secondary",
                action: "gallery-clear",
                disabled: selectedCount === 0
            },
            {
                type: "button",
                id: "avh-gallery-delete",
                label: `Delete selected (${selectedCount})`,
                variant: "danger",
                action: "gallery-delete",
                disabled: selectedCount === 0
            }
        ]
    };
}


function buildGalleryWindowBody(): Equicord.UiNode {
    const entries = galleryEntries();
    return {
        type: "stack",
        width: "100vw",
        height: "100vh",
        background: "#00000099",
        align: "center",
        justify: "center",
        action: "gallery-backdrop",
        hoverBackground: "#00000099",
        children: [
            {
                type: "stack",
                width: "70vw",
                maxWidth: 960,
                height: "82vh",
                maxHeight: 760,
                padding: 16,
                gap: 10,
                radius: 16,
                border: true,
                borderColor: "#ffffff1f",
                background: "#111214fa",
                action: "noop",
                hoverBackground: "#111214fa",
                children: [
                    galleryHeaderNode(entries, true),
                    galleryStorageNode(entries),
                    entries.length
                        ? galleryGridNode(entries, 520, "avh-gallery-modal", true)
                        : { type: "text", text: "No avatar records yet", size: 13, color: "muted" },
                    galleryToolbarNode(entries)
                ]
            }
        ]
    };
}

export function refreshGalleryUi(): void {
    redrawSettings();
    if (galleryModalHandle) {
        try {
            galleryModalHandle.update({ body: buildGalleryWindowBody() });
        } catch (e) {
            log.warn("Updating gallery window failed", e);
        }
    }
}

export function closeGalleryWindow(): void {
    galleryConfirmingDelete = false;
    const handle = galleryModalHandle;
    galleryModalHandle = null;
    if (!handle) return;
    try {
        handle.close();
    } catch (e) {
        log.warn("Closing avatar gallery failed", e);
    }
}

export function openAvatarGalleryWindow(): void {
    if (galleryModalHandle) closeGalleryWindow();
    galleryConfirmingDelete = false;
    galleryLastActionAt = Date.now();
    galleryLastClick = null;
    let handle: Equicord.CustomModalHandle | null = null;
    const onClose = (): void => {
        galleryConfirmingDelete = false;
        if (galleryModalHandle === handle) galleryModalHandle = null;
        handle = null;
    };
    handle = openModal({
        title: "Avatar gallery",
        size: "xl",
        overlay: true,
        body: buildGalleryWindowBody(),
        footer: [],
        onAction(action, value) {
            if (!handle) return;
            if (action === "key" && typeof value === "string" && value.toLowerCase() === "escape") {
                closeGalleryWindow();
                return;
            }
            if (action === "noop") {
                galleryLastActionAt = Date.now();
                return;
            }
            if (action === "gallery-backdrop") {
                if (Date.now() - galleryLastActionAt < 350) return;
                galleryLastActionAt = Date.now();
                closeGalleryWindow();
                return;
            }
            galleryLastActionAt = Date.now();
            if (action === "gallery-close") {
                closeGalleryWindow();
                return;
            }
            handleGalleryAction(action);
        },
        onClose
    });
    if (!handle.native) {
        handle = null;
        toast("Could not open the avatar gallery window", "warning");
        return;
    }
    galleryModalHandle = handle;
}

export function handleGalleryAction(action: string): void {
    if (action === "gallery-open") {
        openAvatarGalleryWindow();
        return;
    }
    if (action.startsWith("gallery-view:")) {
        const now = Date.now();
        const key = action.slice("gallery-view:".length);
        if (galleryLastClick?.action === "toggle" && galleryLastClick.key === key && now - galleryLastClick.at < 250) return;
        galleryLastClick = { action: "view", key, at: now };
        // The gallery window is its own modal; close it first so the viewer
        // cannot end up behind a stale gallery handle.
        closeGalleryWindow();
        openAvatarGalleryViewer(key);
        return;
    }
    if (action.startsWith("gallery-toggle:")) {
        const now = Date.now();
        const key = action.slice("gallery-toggle:".length);
        if (galleryLastClick?.action === "view" && galleryLastClick.key === key && now - galleryLastClick.at < 250) return;
        galleryLastClick = { action: "toggle", key, at: now };
        if (gallerySelected.has(key)) gallerySelected.delete(key);
        else gallerySelected.add(key);
        refreshGalleryUi();
        return;
    }
    if (action === "gallery-select-all") {
        for (const entry of galleryEntries()) gallerySelected.add(entry.key);
        refreshGalleryUi();
        return;
    }
    if (action === "gallery-clear") {
        galleryConfirmingDelete = false;
        gallerySelected.clear();
        refreshGalleryUi();
        return;
    }
    if (action === "gallery-download-selected") {
        const targets = galleryEntries().filter(entry => gallerySelected.has(entry.key));
        if (!targets.length) return;
        void (async () => {
            let done = 0;
            for (const entry of targets) {
                try {
                    if (await downloadAvatar(entry.userId, entry.rec, { direct: true, quiet: true })) done++;
                } catch (e) {
                    log.warn("Downloading gallery avatar failed", entry.userId, entry.rec.hash, e);
                }
            }
            if (done > 0) toast(`Downloaded ${done} avatar${done === 1 ? "" : "s"} to Downloads`, "success");
        })();
        return;
    }
    if (action === "gallery-delete") {
        if (!galleryEntries().some(entry => gallerySelected.has(entry.key))) return;
        galleryConfirmingDelete = true;
        refreshGalleryUi();
        return;
    }
    if (action === "gallery-delete-cancel") {
        galleryConfirmingDelete = false;
        refreshGalleryUi();
        return;
    }
    if (action === "gallery-delete-confirm") {
        galleryConfirmingDelete = false;
        const targets = galleryEntries().filter(entry => gallerySelected.has(entry.key));
        refreshGalleryUi();
        if (!targets.length) return;
        void (async () => {
            let deleted = 0;
            let failed = 0;
            for (const entry of targets) {
                const rec = getHistory(entry.userId).find(r => sameHash(r.hash, entry.rec.hash));
                if (!rec) {
                    gallerySelected.delete(entry.key);
                    continue;
                }
                try {
                    if (await removeRecord(entry.userId, rec)) {
                        forgetAvatarEvidence(entry.userId, rec.hash);
                        gallerySelected.delete(entry.key);
                        deleted++;
                    } else {
                        failed++;
                    }
                } catch (e) {
                    failed++;
                    log.warn("Deleting gallery record failed", entry.userId, rec.hash, e);
                }
            }
            refreshGalleryUi();
            if (deleted) toast(`Deleted ${deleted} avatar${deleted === 1 ? "" : "s"}`, "success");
            if (failed) toast("Failed to delete some avatars", "critical");
        })();
    }
}
