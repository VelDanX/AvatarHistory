/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { UserStore } from "@api/Stores";
import { log } from "@utils/Logger";
import { openModal } from "@utils/modal";

import { blobAssetPath, ensureAvatarBlob, hasLocalBlob, isImageUnavailable, touchBlobPath } from "../../store";
import { getHistory, history, isTracked, removeRecord, clearUserHistory, setTracked, subscribeHistory } from "../../store";
import { avatarUrlForRecord, recordCdnSize } from "../../cdnUrl";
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
    formatDateTime,
    avatarUrlForOverview,
    copyText,
    imageSrcFor,
    toast
} from "../common";
import { placeholderStage, placeholderTile } from "../avatarPlaceholder";
import { galleryEntries } from "../galleryStore";
import { applyAvatar, applyCroppedAvatar, copyUrlForRecord, downloadAvatar } from "./actions";

interface LightboxState {
    selectedKey: string | null;
    lastIndex: number;
    zoom: number;
    panX: number;
    panY: number;
    confirm: "delete" | "clear" | "set" | null;
    confirmKey: string | null;
    more: boolean;
    imageMenu: boolean;
    setting: boolean;
    railToken: number;
    railOffset: number;
    crop: {
        recKey: string;
        userId: string;
        x: number;
        y: number;
        size: number;
        busy: boolean;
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

const CROP_STAGE = { max: 360, marginX: 48, marginY: 300 };
const CROP_FRAME_SIZE = 360;
const CROP_MIN_SIZE = 0.15;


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


function buildCropOverlay(
    rec: AvatarRecord,
    imageUrl: string,
    stageUnavailable: boolean,
    crop: NonNullable<LightboxState["crop"]>
): Equicord.UiNode {
        const frame = CROP_FRAME_SIZE;
        const cropX = Math.round(crop.x * frame);
        const cropY = Math.round(crop.y * frame);
        const cropSize = Math.max(1, Math.round(crop.size * frame));
        const dimChildren: Equicord.UiNode[] = [];
        if (cropY > 0) {
            dimChildren.push({
                type: "stack",
                absolute: true,
                left: 0,
                top: 0,
                width: frame,
                height: cropY,
                background: "#000000a6",
                children: []
            });
        }
        const bottomY = cropY + cropSize;
        if (bottomY < frame) {
            dimChildren.push({
                type: "stack",
                absolute: true,
                left: 0,
                top: bottomY,
                width: frame,
                height: frame - bottomY,
                background: "#000000a6",
                children: []
            });
        }
        if (cropX > 0) {
            dimChildren.push({
                type: "stack",
                absolute: true,
                left: 0,
                top: cropY,
                width: cropX,
                height: cropSize,
                background: "#000000a6",
                children: []
            });
        }
        if (bottomY < frame || cropX + cropSize < frame) {
            const rightWidth = frame - (cropX + cropSize);
            if (rightWidth > 0) {
                dimChildren.push({
                    type: "stack",
                    absolute: true,
                    left: cropX + cropSize,
                    top: cropY,
                    width: rightWidth,
                    height: cropSize,
                    background: "#000000a6",
                    children: []
                });
            }
        }
        const cropStage: Equicord.UiNode = {
            type: "stack",
            width: frame,
            height: frame,
            radius: 16,
            overflowHidden: true,
            background: "#111214",
            align: "center",
            justify: "center",
            children: [
                stageUnavailable
                    ? placeholderTile(rec, frame, 0)
                    : {
                        type: "image",
                        src: imageUrl,
                        size: frame,
                        width: frame,
                        height: frame,
                        radius: 0
                    },
                ...dimChildren,
                {
                    type: "stack",
                    absolute: true,
                    left: cropX,
                    top: cropY,
                    width: cropSize,
                    height: cropSize,
                    radius: 6,
                    border: true,
                    borderWidth: 2,
                    borderColor: "#ffffff",
                    children: [
                        ...([1 / 3, 2 / 3].flatMap(f => ([
                            {
                                type: "stack",
                                absolute: true,
                                left: Math.round(cropSize * f),
                                top: 0,
                                width: 1,
                                height: cropSize,
                                background: "#ffffff38",
                                children: []
                            },
                            {
                                type: "stack",
                                absolute: true,
                                left: 0,
                                top: Math.round(cropSize * f),
                                width: cropSize,
                                height: 1,
                                background: "#ffffff38",
                                children: []
                            }
                        ] as Equicord.UiNode[]))),
                        {
                            type: "stack",
                            absolute: true,
                            right: 4,
                            bottom: 4,
                            width: 22,
                            height: 22,
                            radius: 11,
                            border: true,
                            borderWidth: 2,
                            borderColor: "#111214",
                            background: "#ffffff",
                            align: "center",
                            justify: "center",
                            children: []
                        }
                    ]
                }
            ]
        };
        const cropControls: Equicord.UiNode = {
            type: "row",
            absolute: true,
            left: 0,
            right: 0,
            bottom: 54,
            justify: "center",
            children: [
                {
                    type: "row",
                    gap: 10,
                    align: "center",
                    children: [
                        {
                            type: "button",
                            id: "avh-crop-cancel",
                            label: "Cancel",
                            variant: "secondary",
                            action: "crop-cancel",
                            disabled: crop.busy
                        },
                        {
                            type: "button",
                            id: "avh-crop-confirm",
                            label: crop.busy ? "Setting…" : "Set avatar",
                            variant: "primary",
                            action: "crop-confirm",
                            disabled: crop.busy
                        }
                    ]
                }
            ]
        };
    return {
        type: "stack",
        width: "100vw",
        height: "100vh",
        background: "#0b0c0e",
        action: "noop",
        hoverBackground: "#0b0c0e",
        children: [

                {
                    type: "row",
                    absolute: true,
                    top: 20,
                    left: 20,
                    right: 20,
                    justify: "between",
                    align: "center",
                    children: [
                        {
                            type: "row",
                            gap: 10,
                            align: "center",
                            children: [
                                { type: "text", text: "Set avatar", size: 20, weight: 700 },
                                { type: "text", text: "Drag the square to move it, or the corner to resize.", size: 13, color: "muted" }
                            ]
                        },
                        {
                            type: "button",
                            id: "avh-crop-head-cancel",
                            label: "Cancel",
                            variant: "secondary",
                            action: "crop-cancel"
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
                    align: "center",
                    justify: "center",
                    children: [cropStage]
                },
            cropControls
        ]
    };
}

function buildLightboxBody(source: LightboxSource, state: LightboxState): Equicord.UiNode {
    const resolved = resolveSelection(source, state);
    if (!resolved) {
        return {
            type: "stack",
            gap: 8,
            children: [{ type: "text", text: "No avatar records yet." }]
        };
    }

    const { list, index, rec, userId } = resolved;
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
    if (state.crop) {
        const crop = state.crop;
        return {
            type: "stack",
            width: "100vw",
            height: "100vh",
            stage: CROP_STAGE,
            ...(crop ? { crop: { x: crop.x, y: crop.y, size: crop.size } } : {}),
            children: [buildCropOverlay(rec, imageUrl, stageUnavailable, crop)]
        } as Equicord.UiNode;
    }
    const dateMeta = `${formatDateTime(rec.timestamp)}${rec.width > 0 && rec.height > 0 ? ` · ${rec.width}×${rec.height}` : ""}`;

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
            iconSize: 24,
            radius: 12,
            action: "set",
            disabled: state.setting
        },
        {
            type: "button",
            id: "avh-download",
            label: "",
            icon: "icons/CloudDownload.svg",
            tooltip: hasLocalBlob(userId, rec) ? "Download (local copy)" : "Download",
            color: hasLocalBlob(userId, rec) ? "positive" : "muted",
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
                    type: "row",
                    gap: 6,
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
                            text: displayNameFor(userId, userId),
                            size: 13,
                            weight: 600,
                            color: "text"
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
                    id: `avh-rail-${state.railToken}`,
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
        const rows: Equicord.UiNode[] = [
            menuRow("Set as avatar", "set"),
            menuRow("Download", "download"),
            menuRow("Copy URL", "copy"),
            menuRow("Delete", "delete", true)
        ];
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
        imageMenu: false,
        setting: false,
        railToken: 0,
        railOffset: -(start * (RAIL_SLOT_SIZE + 10)),
        crop: null
    };
    let lastStageClick = 0;
    let lastPanAt = 0;
    let lastActionAt = 0;
    let closed = false;
    let unsubscribe: (() => void) | null = null;
    let handle: Equicord.CustomModalHandle | null = null;
    let railAnimTimer: ReturnType<typeof setTimeout> | null = null;
    let railAnimToken = 0;

    const cleanup = (): void => {
        if (closed) return;
        closed = true;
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
                state.crop = null;
                refresh();
            }
            return;
        }
        if (state.more || state.imageMenu) {
            if (key === "escape") {
                state.more = false;
                state.imageMenu = false;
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
            state.crop = null;
            if (state.confirm === "delete" || state.confirm === "set") {
                state.confirm = null;
                state.confirmKey = null;
            }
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
        state.imageMenu = false;
        animateRail(-(next * (RAIL_SLOT_SIZE + 10)));
    };

    handle = openModal({
        title: source.kind === "gallery" ? "Avatar gallery" : `Avatar history — ${displayNameFor(source.userId)}`,
        size: "xl",
        overlay: true,
        body: buildLightboxBody(source, state),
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
                // backdrop right after the real action. Ignore that echo, and
                // the drag-pan release echo as well.
                if (Date.now() - lastActionAt < 350) return;
                if (Date.now() - lastPanAt < 500) return;
                if (state.crop) return;
                if (state.more || state.imageMenu) {
                    state.more = false;
                    state.imageMenu = false;
                    refresh();
                    return;
                }
                if (value === "prev" || value === "next") {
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
                void applyCroppedAvatar(item.userId, item.rec, { x: crop.x, y: crop.y, size: crop.size }).then(ok => {
                    if (!state.crop) return;
                    state.crop.busy = false;
                    if (ok) state.crop = null;
                    refresh();
                });
                return;
            }
            if (action === "crop-move" || action === "crop-resize") {
                const crop = state.crop;
                if (!crop || crop.busy) return;
                const parts = String(value ?? "").split(",").map(Number);
                const dx = parts[0], dy = parts[1];
                if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
                if (action === "crop-move") {
                    crop.x = clamp(crop.x + dx, 0, 1 - crop.size);
                    crop.y = clamp(crop.y + dy, 0, 1 - crop.size);
                } else {
                    const maxSize = Math.min(1 - crop.x, 1 - crop.y);
                    crop.size = clamp(crop.size + (dx + dy) / 2, Math.min(CROP_MIN_SIZE, maxSize), maxSize);
                }
                refresh();
                return;
            }
            if (action === "key") {
                keyHandler(String(value ?? "").toLowerCase());
                return;
            }
            if (action === "prev" || action === "next") {
                const resolved = currentResolved();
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
                lastPanAt = Date.now();
                if (state.zoom <= ZOOM_MIN + 0.001) return;
                const parts = String(value ?? "").split(",").map(Number);
                const dx = parts[0], dy = parts[1];
                if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
                const limit = (state.zoom - 1) / 2;
                state.panX = clamp(state.panX + dx, -limit, limit);
                state.panY = clamp(state.panY + dy, -limit, limit);
                refresh();
                return;
            }
            if (action === "stage") {
                if (Date.now() - lastPanAt < 350) return;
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
                state.confirmKey = null;
                refresh();
                return;
            }
            if (action === "image-menu") {
                state.imageMenu = true;
                state.more = false;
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
            if (action === "set") {
                if (state.imageMenu || state.more) {
                    state.imageMenu = false;
                    state.more = false;
                }
                const item = currentItem();
                if (!item) return;
                state.confirm = null;
                state.confirmKey = null;
                state.more = false;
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
            if (action === "set-confirm") {
                const item = confirmItem();
                if (!item || state.setting) return;
                state.confirm = null;
                state.confirmKey = null;
                state.setting = true;
                refresh();
                void (async () => {
                    try {
                        await applyAvatar(item.userId, item.rec);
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
                const self = UserStore.getCurrentUser()?.id === uid;
                const auto = !self && settings.store.trackFriends && isFriend(uid);
                if (self || auto) return;
                const next = !isTracked(uid);
                void setTracked(uid, next).catch(e => {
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

export function openAvatarHistoryModal(userId: string, startIndex = 0): void {
    if (!userId) return;
    if (shouldTrack(userId)) captureUserFromStore(userId);
    openLightbox({ kind: "user", userId }, startIndex);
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
