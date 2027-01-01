/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { addGatewayListener } from "@api/Gateway";
import { addProfileSection, removeProfileSection } from "@api/ProfileSections";
import { log } from "@utils/Logger";
import definePlugin from "@utils/types";

import { registerContextMenus } from "./src/contextMenu";
import { startAvatarHistory, stopAvatarHistory } from "./src/services";
import { settings } from "./src/settings";
import { gateway } from "./src/sync/gateway";
import {
    closeAvatarHistoryModal,
    closeGalleryWindow,
    handleExtensionClick,
    handleLightboxKey,
    handleSettingsPageAction,
    renderProfileSection,
    renderSettingsPage
} from "./src/ui";

const cleanups: Array<() => void> = [];

export default definePlugin({
    name: "AvatarHistory",
    description: "Passively save avatar history of tracked users and browse it from their profile.",
    version: "0.0.7",
    authors: [{ name: "VelDanX", id: "1348551557355933759" }],
    tags: ["Utility"],
    settings,
    settingsTab: {
        render: renderSettingsPage,
        onAction: handleSettingsPageAction,
        visible: () => !settings.store.hideSettingsTab
    },

    gateway: {
        ...gateway,
        "equicord:extension-click"(payload: Equicord.UiClickEvent) {
            handleExtensionClick(payload);
        },
        // Node controls emit both events; listening to both keeps the section
        // clickable whichever one the host sends first.
        "equicord:extension-action"(payload: Equicord.UiClickEvent) {
            handleExtensionClick(payload);
        }
    },

    start() {
        startAvatarHistory();
        addProfileSection("avatarHistory", renderProfileSection, 10, true);
        registerContextMenus(cleanups);
        cleanups.push(addGatewayListener("equicord:keydown", (data: any) => {
            // A held key repeats; acting on repeats cascades Escape through
            // every modal underneath once the first one has closed.
            if (data?.repeat) return;
            if (typeof data?.key === "string") handleLightboxKey(data.key);
        }));
        log.info("AvatarHistory started");
    },

    stop() {
        closeAvatarHistoryModal();
        closeGalleryWindow();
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
