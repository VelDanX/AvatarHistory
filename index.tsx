/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./src/style.css";

import { SettingsStore } from "@api/Settings";
import { ImageIcon } from "@components/Icons";
import { openPluginModal } from "@components/settings/tabs/plugins/PluginModal";
import SettingsPlugin from "@plugins/_core/settings";
import { Logger } from "@utils/Logger";
import { removeFromArray } from "@utils/misc";
import definePlugin from "@utils/types";
import { User } from "@vencord/discord-types";
import { SettingsRouter, UserStore } from "@webpack/common";

import Plugins from "~plugins";

import { userContextPatch } from "./src/contextMenu";
import { startAvatarHistory, stopAvatarHistory, whenStoreLoaded } from "./src/services";
import { settings } from "./src/settings";
import { recordUserAvatar, recordUserIfChanged } from "./src/tracking";
import { closeAvatarGalleryModal } from "./src/ui/AvatarGallery";
import { AvatarHistorySettingsTab } from "./src/ui/AvatarHistoryTab";
import { closeAvatarLightbox } from "./src/ui/lightbox/Lightbox";
import { AvatarHistoryProfileSection } from "./src/ui/ProfileSection";

const log = new Logger("AvatarHistory");

/**
 * Records a user from a flux event, logging a failure instead of dropping it.
 *
 * Nothing awaits a dispatch handler, so a rejection from the CDN probe or the
 * store write would arrive as an unhandled rejection with no indication of
 * which event or user produced it. `GUILD_MEMBERS_CHUNK_BATCH` in particular
 * fans out over every member of every guild the client has open, so a shared
 * failure there repeats dozens of times.
 */
function recordUserQuietly(user: Partial<User> | undefined, source: string): void {
    recordUserIfChanged(user)?.catch(e => log.warn(`${source}: failed to record ${user?.id}`, e));
}

function removeSettingsTab(): void {
    removeFromArray(SettingsPlugin.customEntries, e => e.key === "equicord_avatar_history");
    cleanupSettingsListener?.();
    cleanupSettingsListener = null;
}

function syncSettingsTab(navigate = false): void {
    const hidden = settings.store.hideSettingsTab;
    const exists = SettingsPlugin.customEntries.some(e => e.key === "equicord_avatar_history");
    let changed = false;
    if (hidden && exists) {
        removeFromArray(SettingsPlugin.customEntries, e => e.key === "equicord_avatar_history");
        changed = true;
    } else if (!hidden && !exists) {
        SettingsPlugin.customEntries.push({
            key: "equicord_avatar_history",
            title: "AvatarHistory",
            Component: AvatarHistorySettingsTab,
            Icon: ImageIcon,
        });
        changed = true;
    }
    // The settings modal caches its sidebar layout; reopening the current
    // settings route refreshes it when the tab is toggled while playing.
    // On plugin start the entry is simply registered — never open settings
    // unasked (that used to pop the tab open on every client launch).
    if (changed && navigate) {
        try {
            if (hidden) SettingsRouter.openUserSettings("equicord_main_panel");
            else SettingsRouter.openUserSettings("equicord_avatar_history_panel");
        } catch { }
    }
}

let cleanupSettingsListener: (() => void) | null = null;

export default definePlugin({
    name: "AvatarHistory",
    description: "Passively save avatar history of tracked users and browse it from their profile.",
    authors: [{ name: "VelDanX", id: 1348551557355933759n }],
    version: "0.0.7",
    settings,
    dependencies: ["ProfileCollectionsAPI", "ProfileSectionsAPI", "Settings"],

    // The profile collection slot covers user popouts, the account popover and
    // the DM sidebar; AvatarHistory therefore registers only here to avoid a
    // duplicate card in the profile popout.
    renderProfileCollection: {
        priority: 0,
        render: (props: { user?: User; currentUser?: User; isSideBar?: boolean; }) => {
            const id = props.user?.id ?? props.currentUser?.id;
            return id ? <AvatarHistoryProfileSection userId={id} /> : null;
        },
    },
    // The full profile modal (Discord's newer `.MODAL_V2` layout) renders
    // ProfileSectionsAPI slots, not profile collections; the sidebar is left
    // to the collection above so the card is not shown twice there.
    renderProfileSection: {
        priority: 0,
        render: (props: { userId: string; isSideBar: boolean; }) => {
            if (!props.userId || props.isSideBar) return null;
            return <AvatarHistoryProfileSection userId={props.userId} />;
        },
    },

    toolboxActions: {
        "Open AvatarHistory"() {
            if (settings.store.hideSettingsTab) openPluginModal(Plugins.AvatarHistory);
            else SettingsRouter.openUserSettings("equicord_avatar_history_panel");
        },
    },

    contextMenus: {
        "user-context": userContextPatch,
        "user-profile-actions": userContextPatch,
        "user-profile-overflow-menu": userContextPatch,
    },

    // This plugin owns exactly two flux events. USER_UPDATE, PRESENCE_UPDATES
    // and GUILD_MEMBER_UPDATE are deliberately NOT here: they used to be, and
    // every one of them then fired twice — once here and once from the gateway
    // listener of the same event in sync/gateway.ts, which subscribes inside
    // start() and therefore always first. Only claimAvatarAttempt (tracking.ts)
    // kept the second pass from probing the CDN again, so the duplicate cost
    // was pure overhead and no fallback at all: a failed first record stayed
    // suppressed for the attempt TTL. Those three now live solely in
    // sync/gateway.ts, gated on the gatewaySync setting, so the flag finally
    // means what the settings and README say it means. Do not re-add them.
    //
    // What remains are the two events the gateway listeners do not read:
    flux: {
        CURRENT_USER_UPDATE({ user }: { user?: User }) {
            if (!user?.avatar || !settings.store.trackSelf) return;
            whenStoreLoaded(() => {
                if (!settings.store.trackSelf) return;
                // Not via recordUserIfChanged: that one compares against the newest
                // stored hash, and this path is the one that has to notice a change
                // of *your own* avatar — which is precisely a hash the store does not
                // have yet. Direct, and caught: this is the hottest recording path in
                // the plugin, firing on every swap you make.
                recordUserAvatar(user).catch(e => log.warn("CURRENT_USER_UPDATE: failed to record", e));
            });
        },
        // Guild member data carries the current avatar hash without any
        // rendering, so a swap is visible before that avatar hits the screen.
        // A bulk snapshot rather than a per-change event: it fires once per
        // guild on (re)connect and fans out over every member, which is also
        // why it is the one event that can land before loadStore() has read
        // anything — whenStoreLoaded() below defers it out of that window
        // instead of persisting over a not-yet-read store.
        // A newly added friend must be tracked right away, not only after a
        // later gateway event or manual profile view.
        RELATIONSHIP_ADD(payload: { relationship?: any; user?: User; id?: string; type?: number; }) {
            const relationship: any = payload?.relationship ?? payload;
            if (Number(relationship?.type ?? payload?.type) !== 1) return;
            if (!settings.store.trackFriends) return;
            const user: Partial<User> | undefined = relationship?.user ?? payload?.user
                ?? (typeof relationship?.id === "string" ? UserStore.getUser(relationship.id) as User | undefined : undefined);
            if (!user?.id || typeof user.id !== "string") return;
            whenStoreLoaded(() => {
                if (!settings.store.trackFriends) return;
                recordUserAvatar(user as User).catch(e => log.warn("RELATIONSHIP_ADD: failed to record", e));
            });
        },
        GUILD_MEMBERS_CHUNK_BATCH({ chunks }: { chunks?: Array<{ members?: Array<{ user?: Partial<User> }> }> }) {
            whenStoreLoaded(() => {
                for (const chunk of chunks ?? []) {
                    for (const member of chunk?.members ?? []) recordUserQuietly(member?.user, "GUILD_MEMBERS_CHUNK_BATCH");
                }
            });
        },
    },

    start() {
        startAvatarHistory();
        syncSettingsTab();
        const onSettingsChange = (_: unknown, path: string): void => {
            if (path === "plugins.AvatarHistory.hideSettingsTab") syncSettingsTab(true);
        };
        SettingsStore.addGlobalChangeListener(onSettingsChange);
        cleanupSettingsListener = () => SettingsStore.removeGlobalChangeListener(onSettingsChange);
        log.info("AvatarHistory started");
    },

    async stop() {
        removeSettingsTab();
        closeAvatarGalleryModal();
        closeAvatarLightbox();
        await stopAvatarHistory();
        log.info("AvatarHistory stopped");
    },
});
