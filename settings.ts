/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings, SettingsStore } from "@api/Settings";
import { log } from "@utils/Logger";
import { OptionType } from "@utils/types";

import {
    DEFAULT_POLL_INTERVAL_MINUTES,
    DEFAULT_POLL_INTERVAL_SECONDS,
    MAX_POLL_INTERVAL_MS,
    MIN_POLL_INTERVAL_MS
} from "./config";
import { autoPollIntervalMs } from "./poll";
import {
    handleTrackedOverviewAction,
    handleTransferAction,
    renderTrackedOverview,
    renderTransfer
} from "./ui";

let pollSettingsListener: (() => void) | null = null;

export function setPollSettingsListener(listener: (() => void) | null): void {
    pollSettingsListener = listener;
}

export function pollSettingsChanged(): void {
    pollSettingsListener?.();
}

let trackSelfListener: ((on: boolean) => void) | null = null;

export function setTrackSelfListener(listener: ((on: boolean) => void) | null): void {
    trackSelfListener = listener;
}

let trackFriendsListener: ((on: boolean) => void) | null = null;

export function setTrackFriendsListener(listener: ((on: boolean) => void) | null): void {
    trackFriendsListener = listener;
}

export const settings = definePluginSettings({
    trackedOverview: {
        type: OptionType.COMPONENT,
        description: "Overview of tracked users and saved avatar history",
        render: renderTrackedOverview,
        onAction: handleTrackedOverviewAction
    },
    transfer: {
        type: OptionType.COMPONENT,
        description: "Export, import, sync or reset the whole history",
        render: renderTransfer,
        onAction: handleTransferAction
    },
    trackSelf: {
        type: OptionType.BOOLEAN,
        default: true,
        description: "Automatically track your own avatar changes",
        onChange(value) {
            log.info(`Setting trackSelf → ${value ? "on" : "off"}`);
            trackSelfListener?.(value);
        }
    },
    trackFriends: {
        type: OptionType.BOOLEAN,
        default: false,
        description: "Automatically track avatar changes of all your friends",
        onChange(value) {
            log.info(`Setting trackFriends → ${value ? "on" : "off"}`);
            trackFriendsListener?.(value);
            pollSettingsChanged();
        }
    },
    pollTracked: {
        type: OptionType.BOOLEAN,
        default: true,
        description: "Periodically re-check tracked users' avatars through the Discord API. Needs the host's REST support (not available on every platform yet); gateway and store capture keep working either way",
        onChange(value) {
            log.info(`Setting pollTracked → ${value ? "on" : "off"}`);
            pollSettingsChanged();
        }
    },
    gatewaySync: {
        type: OptionType.BOOLEAN,
        default: true,
        description: "Also read avatars off Discord's gateway stream (USER_UPDATE, GUILD_MEMBER_UPDATE, MESSAGE_CREATE, PRESENCE_UPDATE). Changes of tracked users are caught in the background. With this on, the Auto poll interval becomes a floor of 5 minutes",
        onChange(value) {
            log.info(`Setting gatewaySync → ${value ? "on" : "off"}`);
            pollSettingsChanged();
        }
    },
    pollIntervalMode: {
        type: OptionType.SELECT,
        options: [
            { label: "Auto", value: "auto", default: true },
            { label: "Manual", value: "manual" }
        ],
        description: "How the background re-check interval is chosen. Auto tunes it to the number of tracked users (30 s – 30 min); Manual lets you set a fixed interval",
        onChange(value) {
            if (value === "manual") {
                const frozen = Math.round(autoPollIntervalMs(settings.store.trackFriends, settings.store.gatewaySync) / 1000);
                settings.store.pollIntervalSeconds = frozen;
                log.info(`Setting pollIntervalMode → manual, froze ${frozen}s`);
            } else {
                log.info("Setting pollIntervalMode → auto");
            }
            pollSettingsChanged();
        }
    },
    pollIntervalSeconds: {
        type: OptionType.NUMBER,
        default: DEFAULT_POLL_INTERVAL_SECONDS,
        description: "How often (in seconds) tracked users' avatars are re-checked in the background (30–1800 seconds)",
        hidden(): boolean {
            return this.store.pollIntervalMode !== "manual";
        },
        isValid: (value: number) => {
            const seconds = Number(value);
            return (Number.isFinite(seconds)
                && seconds >= MIN_POLL_INTERVAL_MS / 1000
                && seconds <= MAX_POLL_INTERVAL_MS / 1000)
                || "Interval must be between 30 and 1800 seconds";
        },
        onChange() {
            pollSettingsChanged();
        }
    }
});

export function migratePollIntervalSetting(): void {
    // Migrations go through the quiet store so each key is written once.
    const stored = SettingsStore.plain.plugins.AvatarHistory as Record<string, unknown> | undefined;
    if (!stored) return;

    if (Object.hasOwn(stored, "pollIntervalMinutes")) {
        if (!Object.hasOwn(stored, "pollIntervalSeconds")) {
            const minutes = stored.pollIntervalMinutes;
            if (typeof minutes === "number" && minutes > 0) {
                stored.pollIntervalSeconds = minutes * 60;
                if (minutes !== DEFAULT_POLL_INTERVAL_MINUTES) {
                    stored.pollIntervalMode = "manual";
                }
            }
        }
        delete stored.pollIntervalMinutes;
    }

    if (Object.hasOwn(stored, "pollIntervalAuto")) {
        if (stored.pollIntervalAuto === false && typeof stored.pollIntervalMode !== "string") {
            stored.pollIntervalMode = "manual";
        }
        delete stored.pollIntervalAuto;
    }
}
