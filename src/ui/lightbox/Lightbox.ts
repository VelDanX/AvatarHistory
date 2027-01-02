/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { UserStore } from "@api/Stores";
import { log } from "@utils/Logger";
import { openModal } from "@utils/modal";

import { blobAssetPath, ensureAvatarBlob, hasLocalBlob, isImageUnavailable, localBlobAssetPath, removeLocalBlob, touchBlobPath, writeLocalBlob } from "../../store";
import { getHistory, history, isTracked, removeRecord, clearUserHistory, setTracked, subscribeHistory } from "../../store";
import { avatarUrlForRecord, recordCdnSize } from "../../cdnUrl";
import { isKnownSelf } from "../../relationshipModel";
import { settings } from "../../settings";
import { captureUserFromStore, forgetAvatarEvidence, isFriend, rememberCurrentAvatar, resolveKnownUser, shouldTrack } from "../../tracking";
import type { AvatarRecord } from "../../store";
import { buildAvatarUrl } from "../../cdnUrl";
import {
    COPY_SIZE,
    THUMB_REQUEST_SIZE,
    RAIL_SLOT_SIZE,
    RAIL_THUMB_SIZE,
    ZOOM_MAX,
    ZOOM_MIN,
    ZOOM_STEP_FACTOR,
    WHEEL_DOUBLE_CLICK_MS,
    clamp,
    displayNameFor,
    formatBytes,
    formatDateTime,
    avatarUrlForOverview,
    copyText,
    imageSrcFor,
    toast
} from "../common";
import { placeholderStage, placeholderTile } from "../avatarPlaceholder";
import { galleryEntries } from "../galleryStore";
import { parseImageDimensions } from "../../sync/image";
import { applyCroppedAvatar, applyLocalCroppedAvatar, copyAvatarImage, copyUrlForRecord, downloadAvatar } from "./actions";
import { isSupportedClipboardImageFormat, readClipboardImage } from "../imageClipboard";

interface LightboxState {
    selectedKey: string | null;
    lastIndex: number;
    zoom: number;
    panX: number;
    panY: number;
    confirm: "delete" | "clear" | null;
    confirmKey: string | null;
    more: boolean;
    setMenu: boolean;
    imageMenu: boolean;
    imageMenuAt: { x: number; y: number; } | null;
    railToken: number;
    railOffset: number;
    crop: {
        recKey: string;
        userId: string;
        x: number;
        y: number;
        size: number;
        busy: boolean;
        localKey?: string;
        localName?: string;
        localSize?: number;
        localWidth?: number;
        localHeight?: number;
        localFormat?: string;
    } | null;
}

interface LightboxItem {
    userId: string;
    rec: AvatarRecord;
}

type LightboxSource = { kind: "user"; userId: string; } | { kind: "gallery"; };


function galleryItems(source: LightboxSource): LightboxItem[] {
    if (source.kind === "gallery") {
        return galleryEntries().map(entry => ({ userId: entry.userId, rec: entry.rec }));
    }
    return getHistory(source.userId).map(rec => ({ userId: source.userId, rec }));
}

export function lightboxItemKey(item: LightboxItem): string {
    return `${item.userId}:${item.rec.hash.toLowerCase()}`;
}

function resolveSelection(source: LightboxSource, state: LightboxState): {
    list: LightboxItem[];
    index: number;
    item: LightboxItem;
    userId: string;
    rec: AvatarRecord;
} | null {
    const list = galleryItems(source);
    if (!list.length) return null;
    let index = state.selectedKey == null
        ? -1
        : list.findIndex(item => lightboxItemKey(item) === state.selectedKey);
    if (index === -1) index = clamp(state.lastIndex, 0, list.length - 1);
    state.lastIndex = index;
    const item = list[index];
    state.selectedKey = lightboxItemKey(item);
    return { list, index, item, userId: item.userId, rec: item.rec };
}

function stageConfig(hasNav: boolean): { max: number; marginX: number; marginY: number; } {
    return { max: 768, marginX: hasNav ? 188 : 48, marginY: 300 };
}

const CROP_MIN_SIZE = 0.15;
const IMAGE_MENU_WIDTH = 230;
const IMAGE_MENU_HEIGHT = 300;
const MENU_EDGE_MARGIN = 8;
const PAN_DRAG_THRESHOLD = 0.006;

function menuPosition(anchor: { x: number; y: number; }): { left: number; top: number; } {
    let viewport: { width: number; height: number; } | null = null;
    try {
        viewport = equicord.ui.overlay.viewport();
    } catch {
        viewport = null;
    }
    const x = Number.isFinite(anchor.x) ? anchor.x : 0;
    const y = Number.isFinite(anchor.y) ? anchor.y : 0;
    if (!viewport || !Number.isFinite(viewport.width) || !Number.isFinite(viewport.height)) {
        return { left: x, top: y };
    }
    const maxLeft = Math.max(MENU_EDGE_MARGIN, viewport.width - IMAGE_MENU_WIDTH - MENU_EDGE_MARGIN);
    const left = clamp(x, MENU_EDGE_MARGIN, maxLeft);
    const maxTop = Math.max(MENU_EDGE_MARGIN, viewport.height - IMAGE_MENU_HEIGHT - MENU_EDGE_MARGIN);
    const preferredTop = y + IMAGE_MENU_HEIGHT + MENU_EDGE_MARGIN > viewport.height
        ? y - IMAGE_MENU_HEIGHT
        : y;
    const top = clamp(preferredTop, MENU_EDGE_MARGIN, maxTop);
    return { left, top };
}

function zoomAnchorForPointer(
    pointer: Pick<Equicord.SurfacePointerEvent, "clientX" | "clientY"> | undefined,
    stage: { max: number; marginX: number; marginY: number; }
): { x: number; y: number; } {
    if (!pointer || !Number.isFinite(pointer.clientX) || !Number.isFinite(pointer.clientY)) {
        return { x: 0, y: 0 };
    }
    let viewport: { width: number; height: number; } | null = null;
    try {
        viewport = equicord.ui.overlay.viewport();
    } catch {
        viewport = null;
    }
    if (!viewport || !Number.isFinite(viewport.width) || !Number.isFinite(viewport.height)) {
        return { x: 0, y: 0 };
    }
    const frame = Math.max(80, Math.min(viewport.width - stage.marginX, viewport.height - stage.marginY, stage.max));
    const centerX = viewport.width * 0.5;
    const centerY = Math.max(80, viewport.height - 252) * 0.5;
    return {
        x: clamp((pointer.clientX - centerX) / frame, -0.5, 0.5),
        y: clamp((pointer.clientY - centerY) / frame, -0.5, 0.5)
    };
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


function buildStageCropOverlay(crop: NonNullable<LightboxState["crop"]>): Equicord.UiNode {
    const x = clamp(crop.x, 0, 1);
    const y = clamp(crop.y, 0, 1);
    const size = clamp(crop.size, CROP_MIN_SIZE, 1);
    const pct = (value: number): string => `${(Math.max(0, Math.min(1, value)) * 100).toFixed(4)}%`;
    const dim = "#000000a6";
    const dims: Equicord.UiNode[] = [];
    if (y > 0) {
        dims.push({
            type: "stack", absolute: true, top: 0, left: 0, width: "100%", height: pct(y),
            background: dim, children: []
        });
    }
    if (y + size < 1) {
        dims.push({
            type: "stack", absolute: true, top: pct(y + size), left: 0, width: "100%", height: pct(1 - y - size),
            background: dim, children: []
        });
    }
    if (x > 0) {
        dims.push({
            type: "stack", absolute: true, top: pct(y), left: 0, width: pct(x), height: pct(size),
            background: dim, children: []
        });
    }
    if (x + size < 1) {
        dims.push({
            type: "stack", absolute: true, top: pct(y), left: pct(x + size), width: pct(1 - x - size), height: pct(size),
            background: dim, children: []
        });
    }
    const grid: Equicord.UiNode[] = [1 / 3, 2 / 3].flatMap(f => ([
        {
            type: "stack", absolute: true, left: pct(f), top: 0, width: 1, height: "100%",
            background: "#ffffff66", children: []
        },
        {
            type: "stack", absolute: true, left: 0, top: pct(f), width: "100%", height: 1,
            background: "#ffffff66", children: []
        }
    ] as Equicord.UiNode[]));
    return {
        type: "stack",
        absolute: true,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        children: [
            ...dims,
            {
                type: "stack",
                absolute: true,
                left: pct(x),
                top: pct(y),
                width: pct(size),
                height: pct(size),
                radius: 0,
                border: true,
                borderWidth: 2,
                borderColor: "#ffffff",
                children: [
                    ...grid,
                    // Invisible corner hit zones: corners still resize, no visible circles.
                    ...([
                        { type: "stack", absolute: true, top: 0, left: 0, width: 24, height: 24 },
                        { type: "stack", absolute: true, top: 0, right: 0, width: 24, height: 24 },
                        { type: "stack", absolute: true, bottom: 0, left: 0, width: 24, height: 24 },
                        { type: "stack", absolute: true, bottom: 0, right: 0, width: 24, height: 24 }
                    ] as Equicord.UiNode[]).map(handle => ({
                        ...handle,
                        background: "#00000000",
                        children: []
                    } as Equicord.UiNode))
                ]
            }
        ]
    };
}

function buildLightboxBody(source: LightboxSource, state: LightboxState): Equicord.UiNode {
    const resolved = resolveSelection(source, state);
    if (!resolved) {
        return {
            type: "stack",
            gap: 8,
            children: [{ type: "text", text: "No avatar records yet" }]
        };
    }

    const { list, index, rec, userId } = resolved;
    const count = list.length;
    const hasNav = count > 1;
    const stage = stageConfig(hasNav);
    const isSelf = isKnownSelf(userId);
    const tracked = isTracked(userId);
    const autoFriend = !isSelf && settings.store.trackFriends && isFriend(userId);
    const trackingDisabled = isSelf || autoFriend;
    const trackLabel = isSelf
        ? settings.store.trackSelf ? "Tracked automatically (you)" : "Self tracking disabled in settings"
        : autoFriend
            ? "Tracked automatically (friend)"
            : tracked ? "Stop tracking avatar changes" : "Track avatar changes";

    const imageUrl = state.crop?.localKey
        ? localBlobAssetPath(state.crop.localKey)
        : imageSrcFor(userId, rec, recordCdnSize(rec, COPY_SIZE));
    const stageUnavailable = !state.crop?.localKey && isImageUnavailable(userId, rec);
    const metaParts = state.crop?.localKey
        ? [
            `Local image${state.crop.localName ? ` — ${state.crop.localName}` : ""}`,
            state.crop.localWidth && state.crop.localHeight
                ? `${state.crop.localWidth}×${state.crop.localHeight}`
                : "",
            state.crop.localFormat ? state.crop.localFormat.toUpperCase() : "",
            formatBytes(state.crop.localSize ?? 0)
        ].filter(Boolean)
        : [
            formatDateTime(rec.timestamp),
            rec.width > 0 && rec.height > 0 ? `${rec.width}×${rec.height}` : "",
            rec.format ? rec.format.toUpperCase() : "",
            formatBytes(rec.size)
        ].filter(Boolean);
    const dateMeta = metaParts.join(" · ");

    const toolbarButtons: Equicord.UiNode[] = [
        {
            type: "button",
            id: "avh-set",
            label: "",
            icon: "icons/PencilSparkle.svg",
            tooltip: "Set as avatar",
            color: "muted",
            hoverColor: "#ffffff",
            boxSize: 44,
            iconSize: 20,
            radius: 10,
            action: "set-menu",
            active: state.setMenu,
            disabled: Boolean(state.crop?.busy)
        },
        {
            type: "button",
            id: "avh-download",
            label: "",
            icon: "icons/CloudDownload.svg",
            tooltip: hasLocalBlob(userId, rec) ? "Download (local copy)" : "Download",
            color: "muted",
            hoverColor: "#ffffff",
            boxSize: 44,
            iconSize: 20,
            radius: 10,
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
            iconSize: 20,
            radius: 10,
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
            iconSize: 20,
            radius: 10,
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
            iconSize: 20,
            radius: 10,
            action: "more",
            active: state.more
        }
    ];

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
                            weight: 600,
                            color: "muted"
                        },
                        {
                            type: "text",
                            text: `${Math.round(state.zoom * 100)}%`,
                            size: 13,
                            weight: 600,
                            color: "muted"
                        }
                    ]
                },
                { type: "divider", vertical: true, height: 14 },
                {
                    type: "row",
                    gap: 8,
                    align: "center",
                    children: [
                        {
                            type: "image",
                            src: avatarUrlForOverview(userId, 64),
                            size: 22,
                            radius: 11
                        },
                        {
                            type: "text",
                            text: displayNameFor(userId),
                            size: 13,
                            weight: 600,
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
                ...(hasNav && !state.crop ? [{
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
                    radius: 0,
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
                                ...(state.crop ? {} : { action: "stage", rightAction: "image-menu" })
                            } as Equicord.UiNode,
                        ...(state.crop ? [buildStageCropOverlay(state.crop)] : [])
                    ]
                },
                ...(hasNav && !state.crop ? [{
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
                    children: state.crop
                        ? [
                            { type: "text", text: "Drag the square to move it, or a corner to resize.", size: 13, color: "muted" },
                            {
                                type: "button",
                                id: "avh-crop-cancel",
                                label: "Cancel",
                                variant: "secondary",
                                action: "crop-cancel",
                                disabled: state.crop.busy
                            },
                            {
                                type: "button",
                                id: "avh-crop-confirm",
                                label: state.crop.busy ? "Setting…" : "Set as avatar",
                                variant: "secondary",
                                action: "crop-confirm",
                                disabled: state.crop.busy
                            }
                        ] as Equicord.UiNode[]
                        : toolbarButtons
                }
            ]
        }
    ];

    if (!state.confirm && count > 0) {
        const thumbNode = (entry: LightboxItem, i: number): Equicord.UiNode => {
            const active = i === index;
            const record = entry.rec;
            const unavailable = isImageUnavailable(entry.userId, record);
            const imageChild: Equicord.UiNode = unavailable
                ? placeholderTile(record, RAIL_THUMB_SIZE, 10)
                : {
                    type: "image",
                    src: imageSrcFor(entry.userId, record, recordCdnSize(record, THUMB_REQUEST_SIZE)),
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
                background: "#00000000",
                border: active,
                borderWidth: active ? 2 : 0,
                borderColor: "#ffffff",
                align: "center",
                justify: "center",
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
                        hoverBackground: "#00000000",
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
            ...list.map((entry, i) => thumbNode(entry, i)),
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
                    id: "avh-rail",
                    horizontal: true,
                    width: "100vw",
                    height: 96,
                    gap: 10,
                    paddingY: 16,
                    scrollOffset: state.railOffset,
                    children: railChildren
                }
            ]
        });
    }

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
                                { type: "text", text: "Manage", size: 12, weight: 600, color: "muted" }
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

    if (state.setMenu) {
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
                    width: 280,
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
                                { type: "text", text: "Set avatar", size: 12, weight: 600, color: "muted" }
                            ]
                        },
                        menuRow("Set as avatar", "set"),
                        menuRow("Choose image from computer…", "set-local"),
                        menuRow("Paste image from clipboard", "paste-image")
                    ]
                }
            ]
        });
    }

    if (state.imageMenu) {
        const rows: Equicord.UiNode[] = [
            menuRow("Set as avatar", "set"),
            menuRow("Choose image from computer…", "set-local"),
            menuRow("Paste image from clipboard", "paste-image"),
            menuRow("Download", "download"),
            menuRow("Copy image", "copy-image"),
            menuRow("Copy URL", "copy"),
            menuRow("Delete", "delete", true)
        ];
        const pos = state.imageMenuAt ? menuPosition(state.imageMenuAt) : null;
        const panel = {
            type: "stack",
            width: IMAGE_MENU_WIDTH,
            padding: 8,
            gap: 2,
            radius: 12,
            border: true,
            borderColor: "#ffffff1f",
            background: "#111214fa",
            action: "noop",
            children: rows
        } as Equicord.UiNode;
        children.push(pos
            ? {
                type: "stack",
                absolute: true,
                left: pos.left,
                top: pos.top,
                width: IMAGE_MENU_WIDTH,
                padding: 8,
                gap: 2,
                radius: 12,
                border: true,
                borderColor: "#ffffff1f",
                background: "#111214fa",
                action: "noop",
                children: rows
            }
            : {
                type: "row",
                absolute: true,
                left: 0,
                right: 0,
                bottom: 82,
                justify: "center",
                children: [panel]
            });
    }

    if (state.confirm === "delete") {
        children.push(confirmBar("Delete this avatar?", "Delete", "delete-confirm", "danger"));
    } else if (state.confirm === "clear") {
        children.push(confirmBar("Clear all history for this user?", "Clear", "clear-confirm", "danger"));
    }

    if (state.crop?.busy) {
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
        ...(state.crop ? { crop: { x: state.crop.x, y: state.crop.y, size: state.crop.size } } : {}),
        children
    } as Equicord.UiNode;
}

let openHandle: Equicord.CustomModalHandle | null = null;
let openCleanup: (() => void) | null = null;
let lightboxKeyHandler: ((key: string) => void) | null = null;

function openLightbox(source: LightboxSource, startIndex: number, startKey?: string): void {
    const initial = galleryItems(source);
    if (!initial.length) {
        toast(source.kind === "gallery" ? "No avatar records yet" : "No avatar history for this user yet", "info");
        return;
    }

    closeAvatarHistoryModal();

    let start = clamp(startIndex, 0, initial.length - 1);
    if (startKey) {
        const found = initial.findIndex(item => lightboxItemKey(item) === startKey);
        if (found !== -1) start = found;
    }
    const startItem = initial[start];
    const state: LightboxState = {
        selectedKey: startItem ? lightboxItemKey(startItem) : null,
        lastIndex: start,
        zoom: ZOOM_MIN,
        panX: 0,
        panY: 0,
        confirm: null,
        confirmKey: null,
        more: false,
        setMenu: false,
        imageMenu: false,
        imageMenuAt: null,
        railToken: 0,
        railOffset: -(start * (RAIL_SLOT_SIZE + 10)),
        crop: null
    };
    let lastStageClick = 0;
    let lastPanAt = 0;
    let lastActionAt = 0;
    let panAccum = 0;
    let closed = false;
    let unsubscribe: (() => void) | null = null;
    let handle: Equicord.CustomModalHandle | null = null;
    let railAnimTimer: ReturnType<typeof setTimeout> | null = null;
    let railAnimToken = 0;

    const cleanup = (): void => {
        if (closed) return;
        closed = true;
        if (state.crop?.localKey) removeLocalBlob(state.crop.localKey);
        railAnimToken++;
        if (railAnimTimer !== null) {
            clearTimeout(railAnimTimer);
            railAnimTimer = null;
        }
        unsubscribe?.();
        unsubscribe = null;
        if (openCleanup === cleanup) openCleanup = null;
        if (openHandle === handle) openHandle = null;
        if (lightboxKeyHandler === keyHandler) lightboxKeyHandler = null;
        handle = null;
    };
    openCleanup = cleanup;
    const closeSelf = (): void => {
        const current = handle;
        if (!current) return;
        cleanup();
        current.close();
    };

    const currentResolved = () => resolveSelection(source, state);
    const currentItem = (): LightboxItem | null => currentResolved()?.item ?? null;
    const currentRec = (): AvatarRecord | null => currentResolved()?.rec ?? null;
    const currentUserId = (): string | null => currentResolved()?.userId ?? null;
    const confirmItem = (): LightboxItem | null => {
        if (!state.confirmKey) return null;
        return galleryItems(source).find(item => lightboxItemKey(item) === state.confirmKey) ?? null;
    };

    const keyHandler = (key: string): void => {
        if (!handle) return;
        if (state.crop) {
            if (key === "escape") {
                if (state.crop.busy) return;
                if (state.crop.localKey) removeLocalBlob(state.crop.localKey);
                state.crop = null;
                refresh();
            }
            return;
        }
        if (state.more || state.imageMenu || state.setMenu) {
            if (key === "escape") {
                state.more = false;
                state.imageMenu = false;
                state.setMenu = false;
                refresh();
            }
            return;
        }
        if (state.confirm) {
            if (key === "escape") {
                state.confirm = null;
                state.confirmKey = null;
                refresh();
            }
            return;
        }
        if (key === "escape") {
                closeSelf();
            return;
        }
        if (key !== "left" && key !== "right" && key !== "arrowleft" && key !== "arrowright") return;
        const resolved = currentResolved();
        if (!resolved) return;
        const dir = key === "left" || key === "arrowleft" ? -1 : 1;
        select(resolved.index + dir, true);
    };

    const refresh = (): void => {
        if (!handle) return;
        const previousKey = state.selectedKey;
        const resolved = currentResolved();
        if (!resolved) {
            closeSelf();
            return;
        }
        if (previousKey && previousKey !== lightboxItemKey(resolved.item)) {
            resetZoom();
            if (state.crop?.localKey) removeLocalBlob(state.crop.localKey);
            state.crop = null;
            state.confirm = null;
            state.confirmKey = null;
        }
        handle.update({ body: buildLightboxBody(source, state) });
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

    const animateRail = (target: number): void => {
        if (railAnimTimer !== null) {
            clearTimeout(railAnimTimer);
            railAnimTimer = null;
        }
        const token = ++railAnimToken;
        const from = state.railOffset;
        const delta = target - from;
        if (Math.abs(delta) < 1) {
            state.railOffset = target;
            state.railToken++;
            refresh();
            return;
        }
        const started = Date.now();
        const duration = 180;
        const step = (): void => {
            if (closed || token !== railAnimToken) return;
            const t = Math.min(1, (Date.now() - started) / duration);
            const eased = 1 - Math.pow(1 - t, 3);
            state.railOffset = from + delta * eased;
            state.railToken++;
            refresh();
            if (t < 1) {
                railAnimTimer = setTimeout(step, 16);
            } else {
                state.railOffset = target;
                railAnimTimer = null;
            }
        };
        step();
    };

    const select = (nextIndex: number, wrap = false): void => {
        const list = galleryItems(source);
        if (!list.length) return;
        const next = wrap
            ? (nextIndex + list.length) % list.length
            : clamp(nextIndex, 0, list.length - 1);
        state.selectedKey = lightboxItemKey(list[next]);
        state.lastIndex = next;
        lastStageClick = 0;
        resetZoom();
        state.confirm = null;
        state.confirmKey = null;
        state.more = false;
        state.setMenu = false;
        state.imageMenu = false;
        animateRail(-(next * (RAIL_SLOT_SIZE + 10)));
    };

    const openLocalImage = (item: LightboxItem, bytes: Uint8Array, name: string, ext: string): void => {
        const normalized = ext === "jpg" ? "jpeg" : ext;
        const key = `${item.userId}/local-${Date.now()}.${normalized}`;
        if (!writeLocalBlob(key, bytes)) {
            toast("Could not store the selected image", "critical");
            return;
        }
        if (state.crop?.localKey && state.crop.localKey !== key) removeLocalBlob(state.crop.localKey);
        state.confirm = null;
        state.confirmKey = null;
        state.more = false;
        state.imageMenu = false;
        state.setMenu = false;
        resetZoom();
        const dims = parseImageDimensions(bytes, normalized === "gif" ? "gif" : normalized === "webp" ? "webp" : "png");
        state.crop = {
            recKey: `local:${key}`,
            userId: item.userId,
            x: 0,
            y: 0,
            size: 1,
            busy: false,
            localKey: key,
            localName: name,
            localSize: bytes.length,
            localWidth: dims?.width ?? 0,
            localHeight: dims?.height ?? 0,
            localFormat: normalized
        };
        refresh();
    };

    handle = openModal({
        title: source.kind === "gallery" ? "Avatar gallery" : `Avatar history — ${displayNameFor(source.userId)}`,
        size: "xl",
        overlay: true,
        body: buildLightboxBody(source, state),
        footer: [],
        onAction(action: string, value?: string, pointer?: Pick<Equicord.SurfacePointerEvent, "clientX" | "clientY">) {
            const current = handle;
            if (!current) return;
            if (action === "noop") {
                lastActionAt = Date.now();
                return;
            }
            if (action === "backdrop") {
                // GPUI sends the same mouse-up to overlapping hitboxes, so a
                // click on a rail thumb/menu row also reaches the full-screen
                // backdrop right after the real action. Ignore that echo, and
                // the drag-pan release echo as well.
                if (Date.now() - lastActionAt < 350) return;
                if (Date.now() - lastPanAt < 500) return;
                if (state.crop) return;
                if (state.more || state.imageMenu || state.setMenu) {
                    state.more = false;
                    state.imageMenu = false;
                    state.setMenu = false;
                    refresh();
                    return;
                }
                if (value === "prev" || value === "next") {
                    if (state.crop || state.confirm) return;
                    const resolved = currentResolved();
                    if (resolved) {
                        lastActionAt = Date.now();
                        select(resolved.index + (value === "prev" ? -1 : 1), true);
                        return;
                    }
                }
                closeSelf();
                return;
            }
            lastActionAt = Date.now();
            if (action === "crop-cancel") {
                if (state.crop?.busy) return;
                if (state.crop?.localKey) removeLocalBlob(state.crop.localKey);
                state.crop = null;
                refresh();
                return;
            }
            if (action === "crop-confirm") {
                const crop = state.crop;
                if (!crop || crop.busy) return;
                const item = currentItem();
                if (!item) return;
                crop.busy = true;
                refresh();
                const pending = crop.localKey
                    ? applyLocalCroppedAvatar(crop.localKey, crop.localName ?? "", { x: crop.x, y: crop.y, size: crop.size })
                    : applyCroppedAvatar(item.userId, item.rec, { x: crop.x, y: crop.y, size: crop.size });
                void pending.then(ok => {
                    if (!state.crop) return;
                    state.crop.busy = false;
                    if (ok) state.crop = null;
                    refresh();
                });
                return;
            }
            if (action.startsWith("crop-move") || action.startsWith("crop-resize")) {
                const crop = state.crop;
                if (!crop || crop.busy) return;
                const parts = String(value ?? "").split(",").map(Number);
                const dx = parts[0], dy = parts[1];
                if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
                const min = CROP_MIN_SIZE;
                if (action === "crop-move") {
                    crop.x = clamp(crop.x + dx, 0, 1 - crop.size);
                    crop.y = clamp(crop.y + dy, 0, 1 - crop.size);
                } else {
                    // Corner drags keep the opposite corner anchored.
                    if (action.endsWith("-se")) {
                        const max = Math.min(1 - crop.x, 1 - crop.y);
                        crop.size = clamp(crop.size + (dx + dy) / 2, Math.min(min, max), max);
                    } else if (action.endsWith("-nw")) {
                        const right = crop.x + crop.size;
                        const bottom = crop.y + crop.size;
                        const max = Math.min(right, bottom);
                        crop.size = clamp(crop.size - (dx + dy) / 2, Math.min(min, max), max);
                        crop.x = right - crop.size;
                        crop.y = bottom - crop.size;
                    } else if (action.endsWith("-ne")) {
                        const bottom = crop.y + crop.size;
                        const max = Math.min(1 - crop.x, bottom);
                        crop.size = clamp(crop.size + (dx - dy) / 2, Math.min(min, max), max);
                        crop.y = bottom - crop.size;
                    } else if (action.endsWith("-sw")) {
                        const right = crop.x + crop.size;
                        const max = Math.min(right, 1 - crop.y);
                        crop.size = clamp(crop.size + (-dx + dy) / 2, Math.min(min, max), max);
                        crop.x = right - crop.size;
                    }
                }
                refresh();
                return;
            }
            if (action === "key") {
                keyHandler(String(value ?? "").toLowerCase());
                return;
            }
            if (action === "prev" || action === "next") {
                if (state.crop || state.confirm) return;
                const resolved = currentResolved();
                if (!resolved) return;
                select(resolved.index + (action === "prev" ? -1 : 1), true);
                return;
            }
            if (action.startsWith("select:")) {
                if (state.confirm || state.crop) return;
                const index = Number(action.slice(7));
                if (Number.isInteger(index)) select(index);
                return;
            }
            if (action === "wheel") {
                if (state.crop) return;
                const parts = String(value ?? "").split(",").map(Number);
                const [, deltaY, anchorX, anchorY] = parts;
                if (!Number.isFinite(deltaY)) return;
                const factor = Math.exp(deltaY * ZOOM_STEP_FACTOR);
                applyZoom(state.zoom * factor, Number.isFinite(anchorX) ? anchorX : 0, Number.isFinite(anchorY) ? anchorY : 0);
                refresh();
                return;
            }
            if (action === "pan") {
                if (state.crop) return;
                if (state.zoom <= ZOOM_MIN + 0.001) return;
                const parts = String(value ?? "").split(",").map(Number);
                const dx = parts[0], dy = parts[1];
                if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
                const limit = (state.zoom - 1) / 2;
                state.panX = clamp(state.panX + dx, -limit, limit);
                state.panY = clamp(state.panY + dy, -limit, limit);
                panAccum += Math.hypot(dx, dy);
                if (panAccum >= PAN_DRAG_THRESHOLD) {
                    lastPanAt = Date.now();
                    lastStageClick = 0;
                }
                refresh();
                return;
            }
            if (action === "stage") {
                panAccum = 0;
                if (state.crop) return;
                if (Date.now() - lastPanAt < 350) return;
                const now = Date.now();
                if (now - lastStageClick <= WHEEL_DOUBLE_CLICK_MS) {
                    if (state.zoom > ZOOM_MIN + 0.001) {
                        resetZoom();
                    } else {
                        const anchor = zoomAnchorForPointer(pointer, stageConfig(galleryItems(source).length > 1));
                        applyZoom(2, anchor.x, anchor.y);
                    }
                    refresh();
                    lastStageClick = 0;
                } else {
                    lastStageClick = now;
                }
                return;
            }
            if (action === "more") {
                state.more = !state.more;
                state.setMenu = false;
                state.imageMenu = false;
                state.confirm = null;
                state.confirmKey = null;
                refresh();
                return;
            }
            if (action === "set-menu") {
                state.setMenu = !state.setMenu;
                state.more = false;
                state.imageMenu = false;
                state.confirm = null;
                state.confirmKey = null;
                refresh();
                return;
            }
            if (action === "image-menu") {
                state.imageMenu = true;
                state.imageMenuAt = pointer
                    && Number.isFinite(pointer.clientX)
                    && Number.isFinite(pointer.clientY)
                    ? { x: pointer.clientX, y: pointer.clientY }
                    : null;
                state.more = false;
                state.setMenu = false;
                state.confirm = null;
                state.confirmKey = null;
                refresh();
                return;
            }
            if (action === "copy") {
                if (state.imageMenu || state.more) {
                    state.imageMenu = false;
                    state.more = false;
                    refresh();
                }
                const item = currentItem();
                if (!item) return;
                copyText(copyUrlForRecord(item.userId, item.rec), "Avatar URL copied", "Failed to copy avatar URL");
                return;
            }
            if (action === "copy-image") {
                if (state.imageMenu || state.more) {
                    state.imageMenu = false;
                    state.more = false;
                    refresh();
                }
                const item = currentItem();
                if (item) void copyAvatarImage(item.userId, item.rec);
                return;
            }
            if (action === "download") {
                if (state.imageMenu || state.more) {
                    state.imageMenu = false;
                    state.more = false;
                    refresh();
                }
                const item = currentItem();
                if (item) void downloadAvatar(item.userId, item.rec);
                return;
            }
            if (action === "delete") {
                if (state.imageMenu || state.more) {
                    state.imageMenu = false;
                    state.more = false;
                }
                const item = currentItem();
                if (!item) return;
                state.confirm = "delete";
                state.confirmKey = lightboxItemKey(item);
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
                state.confirmKey = null;
                state.more = false;
                refresh();
                return;
            }
            if (action === "set-local") {
                state.setMenu = false;
                if (state.imageMenu || state.more) {
                    state.imageMenu = false;
                    state.more = false;
                }
                const picker = (globalThis as any).equicord?.files?.pickFiles;
                if (typeof picker !== "function") {
                    toast("File picking is not available on this platform", "warning");
                    return;
                }
                void (async () => {
                    try {
                        const picked = await picker({ accept: ".png,.jpg,.jpeg,.webp,.gif", multiple: false });
                        const file = picked?.[0];
                        if (!file?.bytes?.length) return;
                        const item = currentItem();
                        if (!item) return;
                        const name = String(file.name || "image.png");
                        const match = /\.([a-z0-9]+)$/i.exec(name);
                        const ext = (match?.[1] ?? "png").toLowerCase();
                        if (!["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) {
                            toast("Unsupported image format", "critical");
                            return;
                        }
                        openLocalImage(item, file.bytes, name, ext);
                    } catch (e) {
                        log.warn("Picking an image failed", e);
                        toast("Could not open the image picker", "critical");
                    }
                })();
                return;
            }
            if (action === "paste-image") {
                state.setMenu = false;
                if (state.imageMenu || state.more) {
                    state.imageMenu = false;
                    state.more = false;
                }
                refresh();
                void (async () => {
                    try {
                        const image = readClipboardImage();
                        if (!image) {
                            toast("No image in clipboard", "critical");
                            return;
                        }
                        if (!isSupportedClipboardImageFormat(image.format)) {
                            toast("Unsupported image format", "critical");
                            return;
                        }
                        const item = currentItem();
                        if (!item) return;
                        openLocalImage(item, image.bytes, `clipboard.${image.format}`, image.format);
                    } catch (e) {
                        log.warn("Reading clipboard image failed", e);
                        toast("Could not read the clipboard", "critical");
                    }
                })();
                return;
            }
            if (action === "set") {
                state.setMenu = false;
                if (state.imageMenu || state.more) {
                    state.imageMenu = false;
                    state.more = false;
                }
                const item = currentItem();
                if (!item) return;
                state.confirm = null;
                state.confirmKey = null;
                state.more = false;
                resetZoom();
                state.crop = {
                    recKey: lightboxItemKey(item),
                    userId: item.userId,
                    x: 0,
                    y: 0,
                    size: 1,
                    busy: false
                };
                refresh();
                return;
            }
            if (action === "confirm-cancel") {
                state.confirm = null;
                state.confirmKey = null;
                refresh();
                return;
            }
            if (action === "delete-confirm") {
                const item = confirmItem();
                state.confirm = null;
                state.confirmKey = null;
                if (!item) {
                    refresh();
                    return;
                }
                void (async () => {
                    try {
                        if (await removeRecord(item.userId, item.rec)) {
                            forgetAvatarEvidence(item.userId, item.rec.hash);
                            toast("Avatar deleted", "success");
                        } else {
                            toast("Avatar was not deleted", "info");
                        }
                    } catch (e) {
                        log.warn("Deleting avatar record failed", e);
                        toast("Failed to delete avatar", "critical");
                    }
                    if (!galleryItems(source).length) {
                        closeSelf();
                        return;
                    }
                    refresh();
                })();
                return;
            }
            if (action === "clear-confirm") {
                state.confirm = null;
                state.confirmKey = null;
                const uid = currentUserId();
                if (!uid) {
                    refresh();
                    return;
                }
                void (async () => {
                    try {
                        await clearUserHistory(uid);
                        forgetAvatarEvidence(uid);
                        toast("History cleared", "success");
                    } catch (e) {
                        log.warn("Clearing history failed", e);
                        toast("Failed to clear history", "critical");
                    }
                    refresh();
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
                const uid = currentUserId();
                if (!uid) return;
                void rememberCurrentAvatar(uid)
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
                const uid = currentUserId();
                if (!uid) return;
                const self = isKnownSelf(uid);
                const auto = !self && settings.store.trackFriends && isFriend(uid);
                if (self || auto) return;
                const next = !isTracked(uid);
                void setTracked(uid, next).then(() => {
                    if (next) return rememberCurrentAvatar(uid).catch(e => {
                        log.warn("Track avatar changes: failed to record", e);
                        toast("Failed to record avatar", "critical");
                    });
                }).catch(e => {
                    log.warn("Failed to update tracking", uid, e);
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

export function openAvatarHistoryModal(userId: string, startIndex = 0, startKey?: string): void {
    if (!userId) return;
    if (shouldTrack(userId)) captureUserFromStore(userId);
    openLightbox({ kind: "user", userId }, startIndex, startKey);
}

export function openAvatarGalleryViewer(startKey?: string): void {
    const source: LightboxSource = { kind: "gallery" };
    const initial = galleryItems(source);
    if (!initial.length) {
        toast("No avatar records yet", "info");
        return;
    }
    openLightbox(source, 0, startKey);
}

export function closeAvatarHistoryModal(): void {
    const handle = openHandle;
    if (!handle) return;
    openCleanup?.();
    openHandle = null;
    openCleanup = null;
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
