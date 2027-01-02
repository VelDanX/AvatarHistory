/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { UserStore } from "@api/Stores";
import { log } from "@utils/Logger";

import { getFriendIds } from "../poll";
import { allSelfIds, isKnownSelf } from "../relationshipModel";
import { settings } from "../settings";
import { isTracked, listTrackedUsers, setTracked } from "../store";
import { isFriend, resolveKnownUser } from "../tracking";
import { avatarUrlForOverview, copyText, displayNameFor, nameOf, redrawSettings, toast } from "./common";

interface OverviewEntry {
    id: string;
    name: string;
    source: "self" | "friend" | "manual";
}

const TRACKED_PAGE_SIZE = 12;
let trackedPage = 0;

function overviewEntries(): OverviewEntry[] {
    const self = UserStore.getCurrentUser();
    const ids = new Set<string>();
    for (const id of listTrackedUsers()) ids.add(id);
    if (settings.store.trackFriends) {
        for (const id of getFriendIds()) ids.add(id);
    }
    if (settings.store.trackSelf) {
        for (const id of allSelfIds()) ids.add(id);
    }
    const entries: OverviewEntry[] = [...ids].map(id => {
        const source = isKnownSelf(id)
            ? "self"
            : settings.store.trackFriends && isFriend(id)
                ? "friend"
                : "manual";
        const name = source === "self"
            ? (self?.id === id ? nameOf(self) : undefined) ?? displayNameFor(id)
            : displayNameFor(id);
        return { id, name, source };
    });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return entries;
}

function sourceBadge(source: "self" | "friend" | "manual"): Equicord.UiNode {
    const text = source === "self" ? "you" : source === "friend" ? "friend" : "manual";
    return { type: "badge", text, color: "muted", bg: "#ffffff1a" };
}

export function renderTrackedOverview(): Equicord.UiNode {
    const entries = overviewEntries();
    const pages = Math.max(1, Math.ceil(entries.length / TRACKED_PAGE_SIZE));
    if (trackedPage >= pages) trackedPage = pages - 1;
    if (trackedPage < 0) trackedPage = 0;
    const pageEntries = entries.slice(trackedPage * TRACKED_PAGE_SIZE, (trackedPage + 1) * TRACKED_PAGE_SIZE);
    const pager: Equicord.UiNode[] = [];
    if (pages > 1) {
        pager.push(
            {
                type: "button",
                id: "avh-tracked-page-prev",
                label: "Previous",
                variant: "secondary",
                action: "tracked-page-prev",
                disabled: trackedPage === 0
            },
            {
                type: "text",
                text: `${trackedPage + 1} / ${pages}`,
                size: 12,
                color: "muted"
            },
            {
                type: "button",
                id: "avh-tracked-page-next",
                label: "Next",
                variant: "secondary",
                action: "tracked-page-next",
                disabled: trackedPage >= pages - 1
            }
        );
    }
    const children: Equicord.UiNode[] = [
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
                        { type: "text", text: "Tracked users", size: 15, weight: 600, color: "muted" },
                        { type: "text", text: "· " + entries.length, size: 12, color: "muted" }
                    ]
                },
                { type: "row", gap: 8, align: "center", children: pager }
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

    const rows: Equicord.UiNode[] = pageEntries.map(entry => {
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
            paddingX: 8,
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
                            align: "start",
                            children: [
                                {
                                    type: "text",
                                    text: entry.name,
                                    size: 13,
                                    weight: 500,
                                    color: "muted",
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
                                        { type: "icon", icon: "icons/Copy.svg", size: 12, color: "muted" },
                                        { type: "text", text: entry.id, size: 12, color: "muted" }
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
        type: "stack",
        gap: 4,
        children: rows
    });
    return { type: "stack", gap: 8, children };
}

export function handleTrackedOverviewAction(action: string): void {
    if (action === "tracked-page-prev" || action === "tracked-page-next") {
        trackedPage = Math.max(0, trackedPage + (action === "tracked-page-next" ? 1 : -1));
        redrawSettings();
        return;
    }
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
