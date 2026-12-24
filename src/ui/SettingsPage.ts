/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { clamp } from "./common";
import {
    GALLERY_PAGE_SIZE,
    galleryEntries,
    getGalleryPage,
    setGalleryPage
} from "./galleryStore";
import {
    galleryGridNode,
    galleryStorageNode,
    galleryToolbarNode,
    handleGalleryAction,
    refreshGalleryUi
} from "./AvatarGallery";
import { handleTrackedOverviewAction, renderTrackedOverview } from "./TrackedUsersOverview";
import { handleTransferAction, renderTransfer } from "./HistoryTransfer";

export function handleSettingsPageAction(action: string): void {
    if (action === "gallery-page-prev" || action === "gallery-page-next") {
        const entries = galleryEntries();
        const pages = Math.max(1, Math.ceil(entries.length / GALLERY_PAGE_SIZE));
        setGalleryPage(clamp(getGalleryPage() + (action === "gallery-page-next" ? 1 : -1), 0, pages - 1));
        refreshGalleryUi();
        return;
    }
    if (action.startsWith("gallery-")) {
        handleGalleryAction(action);
        return;
    }
    if (action === "export" || action === "import") {
        handleTransferAction(action);
        return;
    }
    handleTrackedOverviewAction(action);
}

export function renderSettingsPage(): Equicord.UiNode {
    const entries = galleryEntries();
    const pages = Math.max(1, Math.ceil(entries.length / GALLERY_PAGE_SIZE));
    const page = clamp(getGalleryPage(), 0, pages - 1);
    if (page !== getGalleryPage()) setGalleryPage(page);
    const pageStart = page * GALLERY_PAGE_SIZE;
    const pageEntries = entries.slice(pageStart, pageStart + GALLERY_PAGE_SIZE);
    const pageEnd = pageStart + pageEntries.length;
    return {
        type: "stack",
        width: "100%",
        gap: 16,
        children: [
            {
                type: "heading",
                title: "Avatar History",
                description: "Browse saved avatars, storage usage, tracked users and plugin settings."
            },
            {
                type: "stack",
                width: "100%",
                gap: 8,
                children: [
                    {
                        type: "row",
                        gap: 8,
                        align: "center",
                        justify: "between",
                        children: [
                            {
                                type: "row",
                                gap: 8,
                                align: "center",
                                children: [
                                    { type: "text", text: "Avatar gallery", size: 15, weight: 600 },
                                    { type: "badge", text: String(entries.length), color: "muted", bg: "#ffffff1a" }
                                ]
                            },
                            {
                                type: "row",
                                gap: 8,
                                align: "center",
                                children: [
                                    {
                                        type: "text",
                                        text: pageStart + 1 + "–" + pageEnd + " of " + entries.length,
                                        size: 12,
                                        color: "muted"
                                    },
                                    {
                                        type: "button",
                                        id: "avh-gallery-page-window",
                                        label: "Open window",
                                        variant: "secondary",
                                        action: "gallery-open"
                                    }
                                ]
                            }
                        ]
                    },
                    galleryStorageNode(entries),
                    entries.length
                        ? galleryGridNode(pageEntries, 380, "avh-gallery-page", true)
                        : { type: "text", text: "No avatar records yet.", size: 13, color: "muted" },
                    {
                        type: "row",
                        gap: 8,
                        align: "center",
                        children: [
                            {
                                type: "button",
                                id: "avh-gallery-page-prev",
                                label: "Previous",
                                variant: "secondary",
                                action: "gallery-page-prev",
                                disabled: page <= 0
                            },
                            {
                                type: "text",
                                text: "Page " + (page + 1) + " of " + pages,
                                size: 12,
                                color: "muted"
                            },
                            {
                                type: "button",
                                id: "avh-gallery-page-next",
                                label: "Next",
                                variant: "secondary",
                                action: "gallery-page-next",
                                disabled: page >= pages - 1
                            }
                        ]
                    },
                    galleryToolbarNode(entries)
                ]
            },
            { type: "divider" },
            renderTrackedOverview(),
            { type: "divider" },
            {
                type: "heading",
                title: "Transfer",
                description: "Export or import the full avatar history."
            },
            renderTransfer(),
            { type: "divider" },
            {
                type: "heading",
                title: "Settings",
                description: "These settings are also available from the plugin card in Plugins."
            },
            { type: "plugin_settings_rows", name: "AvatarHistory" }
        ]
    };
}
