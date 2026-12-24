/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./src/style.css";

import { addProfileSection, removeProfileSection } from "@api/ProfileSections";
import SettingsPlugin from "@plugins/_core/settings";
import { Logger } from "@utils/Logger";
import { removeFromArray } from "@utils/misc";
import definePlugin from "@utils/types";
import { User } from "@vencord/discord-types";
import { SettingsRouter } from "@webpack/common";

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

export default definePlugin({
    name: "AvatarHistory",
    description: "Passively save avatar history of tracked users and browse it from their profile.",
    authors: [{ name: "VelDanX", id: 1348551557355933759n }],
    version: "0.0.7",
    settings,
    dependencies: ["ProfileSectionsAPI", "Settings"],

    toolboxActions: {
        "Open AvatarHistory"() {
            SettingsRouter.openUserSettings("equicord_avatar_history_panel");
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
            whenStoreLoaded(() =>
                // Not via recordUserIfChanged: that one compares against the newest
                // stored hash, and this path is the one that has to notice a change
                // of *your own* avatar — which is precisely a hash the store does not
                // have yet. Direct, and caught: this is the hottest recording path in
                // the plugin, firing on every swap you make.
                recordUserAvatar(user).catch(e => log.warn("CURRENT_USER_UPDATE: failed to record", e)));
        },
        // Guild member data carries the current avatar hash without any
        // rendering, so a swap is visible before that avatar hits the screen.
        // A bulk snapshot rather than a per-change event: it fires once per
        // guild on (re)connect and fans out over every member, which is also
        // why it is the one event that can land before loadStore() has read
        // anything — whenStoreLoaded() below defers it out of that window
        // instead of persisting over a not-yet-read store.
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
        addProfileSection("avatarHistory", props => <AvatarHistoryProfileSection {...props} />);
        SettingsPlugin.customEntries.push({
            key: "equicord_avatar_history",
            title: "AvatarHistory",
            Component: AvatarHistorySettingsTab,
            Icon: AvatarHistoryIcon,
        });
        log.info("AvatarHistory started");
    },

    async stop() {
        removeFromArray(SettingsPlugin.customEntries, e => e.key === "equicord_avatar_history");
        removeProfileSection("avatarHistory");
        closeAvatarGalleryModal();
        closeAvatarLightbox();
        await stopAvatarHistory();
        log.info("AvatarHistory stopped");
    },
});

function AvatarHistoryIcon(props: React.SVGProps<SVGSVGElement>) {
    return (
        <svg viewBox="0 0 24 24" width={24} height={24} fill="currentColor" {...props}>
            <path d="M19 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2zm0 16H5V5h14v14zM8.5 11.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zm-2.5 5h12l-3.5-4.5-2.5 3-2-2.5L6 16z" />
        </svg>
    );
}
