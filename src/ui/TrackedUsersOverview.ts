/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { UserStore } from "@api/Stores";
import { log } from "@utils/Logger";

import { getFriendIds } from "../poll";
import { settings } from "../settings";
import { isTracked, listTrackedUsers, setTracked } from "../store";
import { isFriend, resolveKnownUser } from "../tracking";
import { avatarUrlForOverview, copyText, displayNameFor, nameOf, redrawSettings, toast } from "./common";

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
            ? (self ? nameOf(self) : undefined) ?? "Unknown user"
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
