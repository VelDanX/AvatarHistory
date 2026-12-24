/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { addContextMenuItem } from "@api/ContextMenu";
import { UserStore } from "@api/Stores";
import { log } from "@utils/Logger";
import { showToast } from "@utils/native";

import { settings } from "./settings";
import { isTracked, setTracked } from "./store";
import { isFriend, rememberUserAvatar, syncRecentNow } from "./tracking";
import { confirmResetHistory } from "./ui";

function toast(text: string, kind: "info" | "success" | "warning" | "danger" | "critical" = "info"): void {
    try {
        showToast?.(text, kind);
    } catch (e) {
        log.warn("AvatarHistory toast failed", e);
    }
}

function recordFromMenu(userId: string, what: string): void {
    void rememberUserAvatar(userId).catch(e => {
        log.warn(`"${what}": failed to record ${userId}`, e);
    });
}

export function registerContextMenus(cleanups: Array<() => void>): void {
    const menuIds = ["user-context", "user-profile-actions", "user-profile-overflow-menu"];
    for (const menuId of menuIds) {
        cleanups.push(
            addContextMenuItem(menuId, {
                id: "avh-remember",
                label: "Remember current avatar",
                icon: "icons/Clock.svg",
                separatorBefore: menuId === "user-context",
                render: context => context.userId ? {} : null,
                onClick(event) {
                    if (event.userId) recordFromMenu(event.userId, "Remember current avatar");
                }
            }),
            addContextMenuItem(menuId, {
                id: "avh-toggle-track",
                label: "Track avatar changes",
                icon: "icons/UserSquare.svg",
                render(context) {
                    const userId = context.userId;
                    if (!userId) return null;
                    const me = UserStore.getCurrentUser();
                    if (me?.id === userId) return null;
                    if (settings.store.trackFriends && isFriend(userId)) {
                        return { label: "Tracked automatically (friend)", disabled: true };
                    }
                    return { label: isTracked(userId) ? "Stop tracking avatar changes" : "Track avatar changes" };
                },
                onClick(event) {
                    const userId = event.userId;
                    if (!userId) return;
                    const me = UserStore.getCurrentUser();
                    if (me?.id === userId) return;
                    if (settings.store.trackFriends && isFriend(userId)) return;
                    const next = !isTracked(userId);
                    void setTracked(userId, next).then(() => {
                        if (next) recordFromMenu(userId, "Track avatar changes");
                    }).catch(e => {
                        log.warn("Failed to update tracking", userId, e);
                        toast("Failed to update tracking", "critical");
                    });
                }
            }),
            addContextMenuItem(menuId, {
                id: "avh-sync-recent",
                label: "Sync recent avatars from Discord",
                icon: "icons/Clock.svg",
                render(context) {
                    const me = UserStore.getCurrentUser();
                    return context.userId && me?.id === context.userId ? {} : null;
                },
                onClick() {
                    void syncRecentNow().catch(e => {
                        log.warn("Sync recent avatars: failed", e);
                        toast("Failed to sync recent avatars", "critical");
                    });
                }
            }),
            addContextMenuItem(menuId, {
                id: "avh-reset-all",
                label: "Reset avatar history (all users)",
                icon: "icons/Trash.svg",
                danger: true,
                render(context) {
                    const me = UserStore.getCurrentUser();
                    return context.userId && me?.id === context.userId ? {} : null;
                },
                onClick() {
                    confirmResetHistory();
                }
            })
        );
    }
}
