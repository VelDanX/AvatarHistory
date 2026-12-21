/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { addContextMenuItem } from "@api/ContextMenu";
import { addProfileSection, removeProfileSection } from "@api/ProfileSections";
import { UserStore } from "@api/Stores";
import { log } from "@utils/Logger";
import { showToast } from "@utils/native";
import definePlugin from "@utils/types";

import { startAvatarHistory, stopAvatarHistory, whenStoreLoaded } from "./services";
import { settings } from "./settings";
import { getHistory, isTracked, setTracked } from "./store";
import {
    fillHistoryGaps,
    isFriend,
    pullRecentFromServer,
    rememberUserAvatar,
    recordUserIfChanged,
    shouldTrack,
    syncRecentNow
} from "./tracking";
import type { KnownUser } from "./tracking";
import { closeAvatarHistoryModal, confirmResetHistory, handleExtensionClick, openAvatarHistoryModal, renderProfileSection } from "./ui";

const cleanups: Array<() => void> = [];

function toast(text: string, kind: "info" | "success" | "warning" | "danger" | "critical" = "info"): void {
    try {
        showToast?.(text, kind);
    } catch (e) {
        log.warn("AvatarHistory toast failed", e);
    }
}

function rememberFromMenu(userId: string): void {
    whenStoreLoaded(() => {
        const before = getHistory(userId).length;
        void rememberUserAvatar(userId).then(() => {
            const after = getHistory(userId).length;
            if (after > before) toast("AvatarHistory: current avatar recorded", "success");
            else toast("AvatarHistory: current avatar is already up to date", "info");
        }).catch(e => {
            const message = e instanceof Error ? e.message : "failed to record avatar";
            log.warn(`Remember current avatar: failed for ${userId}`, e);
            toast(`AvatarHistory: ${message}`, "warning");
        });
    });
}

function recordFromGateway(source: string, rawUser: unknown): void {
    if (!rawUser || typeof rawUser !== "object") return;
    const user = rawUser as KnownUser;
    const userId = user.id;
    if (typeof userId !== "string" || !userId || user.avatar === undefined) return;

    const self = UserStore.getCurrentUser();
    const isSelf = !!self && self.id === userId;
    const selfOnlySource = isSelf && (source === "USER_UPDATE" || source === "READY");
    // `gatewaySync` is the switch for the four avatar-bearing chat/presence
    // events; self updates through USER_UPDATE/READY stay tied to trackSelf,
    // and bulk member chunks are a passive member-data source like on web.
    if (!settings.store.gatewaySync && source !== "GUILD_MEMBERS_CHUNK" && !selfOnlySource) return;
    if (!shouldTrack(userId)) return;

    whenStoreLoaded(() => {
        if (!settings.store.gatewaySync && source !== "GUILD_MEMBERS_CHUNK") {
            const freshSelf = UserStore.getCurrentUser();
            const stillSelf = !!freshSelf && freshSelf.id === userId;
            if (!(stillSelf && (source === "USER_UPDATE" || source === "READY"))) return;
        }
        if (!shouldTrack(userId)) return;
        recordUserIfChanged(user)?.catch(e => log.warn(`Gateway ${source}: failed to record ${userId}`, e));
    });
}

function registerContextMenus(): void {
    cleanups.push(
        addContextMenuItem("user-context", {
            id: "avh-view",
            label: "View avatar history",
            icon: "icons/Clock.svg",
            separatorBefore: true,
            render(context) {
                const userId = context.userId;
                return userId && getHistory(userId).length ? {} : null;
            },
            onClick(event) {
                if (event.userId) openAvatarHistoryModal(event.userId);
            }
        }),
        addContextMenuItem("user-context", {
            id: "avh-remember",
            label: "Remember current avatar",
            icon: "icons/Clock.svg",
            render: context => context.userId ? {} : null,
            onClick(event) {
                if (event.userId) rememberFromMenu(event.userId);
            }
        }),
        addContextMenuItem("user-context", {
            id: "avh-toggle-track",
            label: "Track avatar changes",
            icon: "icons/UserSquare.svg",
            render(context) {
                const userId = context.userId;
                if (!userId) return null;
                const me = UserStore.getCurrentUser();
                if (me?.id === userId) return null;
                if (settings.store.trackFriends && isFriend(userId)) {
                    return { label: "Tracked automatically (friend)" };
                }
                return { label: isTracked(userId) ? "Stop tracking avatar changes" : "Track avatar changes" };
            },
            onClick(event) {
                const userId = event.userId;
                if (!userId) return;
                const me = UserStore.getCurrentUser();
                if (me?.id === userId) return;
                if (settings.store.trackFriends && isFriend(userId)) {
                    toast("AvatarHistory: friend tracking is enabled in settings", "info");
                    return;
                }
                const next = !isTracked(userId);
                whenStoreLoaded(() => {
                    void setTracked(userId, next).then(() => {
                        toast(
                            next ? "AvatarHistory: tracking avatar changes" : "AvatarHistory: stopped tracking avatar changes",
                            "success"
                        );
                        if (next) rememberFromMenu(userId);
                    }).catch(e => {
                        log.warn("Failed to update tracking", userId, e);
                        toast("AvatarHistory: failed to update tracking", "danger");
                    });
                });
            }
        }),
        addContextMenuItem("user-context", {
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
                    toast("AvatarHistory: failed to sync recent avatars", "danger");
                });
            }
        }),
        addContextMenuItem("user-context", {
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

export default definePlugin({
    name: "AvatarHistory",
    description: "Passively saves avatar history of tracked users and lets you browse it from their profile.",
    version: "0.0.7",
    authors: [{ name: "VelDanX", id: "1348551557355933759" }],
    tags: ["Utility"],
    settings,

    gateway: {
        READY(data: Record<string, any>) {
            recordFromGateway("READY", data?.user);
            // The plugin starts before the gateway READY on Phoenix, so the
            // startup sweep ran without a current user or cached friends.
            // Retry both once the client actually has its user state.
            whenStoreLoaded(() => {
                void fillHistoryGaps().catch(e => log.warn("READY gap fill failed", e));
                void pullRecentFromServer();
            });
        },
        USER_UPDATE(data: Record<string, any>) {
            recordFromGateway("USER_UPDATE", data?.user ?? data);
        },
        GUILD_MEMBER_UPDATE(data: Record<string, any>) {
            recordFromGateway("GUILD_MEMBER_UPDATE", data?.user);
        },
        GUILD_MEMBERS_CHUNK(data: Record<string, any>) {
            if (!Array.isArray(data?.members)) return;
            for (const member of data.members) {
                const user = member?.user;
                if (user) recordFromGateway("GUILD_MEMBERS_CHUNK", user);
            }
        },
        MESSAGE_CREATE(data: Record<string, any>) {
            recordFromGateway("MESSAGE_CREATE", data?.author);
        },
        PRESENCE_UPDATE(data: Record<string, any>) {
            // A presence user object may be `{ id }` only; without an avatar
            // field it must not read as "default avatar".
            if (data?.user && "avatar" in data.user) recordFromGateway("PRESENCE_UPDATE", data.user);
        },
        "equicord:extension-click"(payload: Equicord.UiClickEvent) {
            handleExtensionClick(payload);
        }
    },

    start() {
        startAvatarHistory();
        addProfileSection("avatarHistory", renderProfileSection, 10);
        registerContextMenus();
        log.info("AvatarHistory started");
    },

    stop() {
        closeAvatarHistoryModal();
        removeProfileSection("avatarHistory");
        for (const cleanup of cleanups.splice(0)) {
            try {
                cleanup();
            } catch (e) {
                log.warn("AvatarHistory cleanup failed", e);
            }
        }
        void stopAvatarHistory().catch(e => log.warn("Stopping avatar history failed", e));
        log.info("AvatarHistory stopped");
    }
});
