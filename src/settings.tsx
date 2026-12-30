/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings, SettingsStore } from "@api/Settings";
import { Logger } from "@utils/Logger";
import { OptionType } from "@utils/types";

import {
    DEFAULT_BLOB_CACHE_BUDGET_MB,
    DEFAULT_BLOB_DOWNLOAD_CONCURRENCY,
    DEFAULT_OBJECT_URL_CACHE_LIMIT,
    DEFAULT_POLL_INTERVAL_MINUTES,
    DEFAULT_POLL_INTERVAL_SECONDS,
    MAX_BLOB_CACHE_BUDGET_MB,
    MAX_BLOB_DOWNLOAD_CONCURRENCY,
    MAX_OBJECT_URL_CACHE_LIMIT,
    MAX_POLL_INTERVAL_MS,
    MIN_BLOB_CACHE_BUDGET_MB,
    MIN_BLOB_DOWNLOAD_CONCURRENCY,
    MIN_OBJECT_URL_CACHE_LIMIT,
    MIN_POLL_INTERVAL_MS
} from "./config";
import { autoPollIntervalMs } from "./poll";
import { AvatarGallerySection } from "./ui/AvatarGallery";
import { HistoryTransfer } from "./ui/HistoryTransfer";
// Intentional cycle settings <-> TrackedUsersOverview. Both sides touch the other
// only at runtime, never at module evaluation. Same rule as store/history.ts.
import { TrackedUsersOverview } from "./ui/TrackedUsersOverview";

const log = new Logger("AvatarHistory");

/**
 * Notifies the live BackgroundSync when a setting affects its cadence or target
 * set. A callback instead of an import keeps settings free of tracking/store
 * cycles; without it a change waited out the old timer (up to 30 minutes).
 */
let pollSettingsListener: (() => void) | null = null;

export function setPollSettingsListener(listener: (() => void) | null): void {
    pollSettingsListener = listener;
}

function pollSettingsChanged(): void {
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
        hidden: true,
        component: () => <TrackedUsersOverview />,
    },
    gallery: {
        type: OptionType.COMPONENT,
        hidden: true,
        component: () => <AvatarGallerySection />,
    },
    transfer: {
        type: OptionType.COMPONENT,
        hidden: true,
        component: () => <HistoryTransfer />,
    },
    cacheBudgetMegabytes: {
        type: OptionType.NUMBER,
        default: DEFAULT_BLOB_CACHE_BUDGET_MB,
        description: "Total storage budget for local avatar image copies, in MB. Once reached, new copies are not cached; history records and existing copies stay untouched. Current usage is shown above",
        isValid: (value: string) => {
            const mb = Number(value);
            return (value !== "" && Number.isFinite(mb)
                && mb >= MIN_BLOB_CACHE_BUDGET_MB
                && mb <= MAX_BLOB_CACHE_BUDGET_MB)
                || `Cache budget must be between ${MIN_BLOB_CACHE_BUDGET_MB} and ${MAX_BLOB_CACHE_BUDGET_MB} MB`;
        },
    },
    downloadConcurrency: {
        type: OptionType.NUMBER,
        default: DEFAULT_BLOB_DOWNLOAD_CONCURRENCY,
        description: "How many avatar images may download at the same time (1–8). Lower values are gentler on the network and CPU; higher values fill a large history faster",
        isValid: (value: string) => {
            const count = Number(value);
            return (value !== "" && Number.isInteger(count)
                && count >= MIN_BLOB_DOWNLOAD_CONCURRENCY
                && count <= MAX_BLOB_DOWNLOAD_CONCURRENCY)
                || `Concurrency must be a whole number from ${MIN_BLOB_DOWNLOAD_CONCURRENCY} to ${MAX_BLOB_DOWNLOAD_CONCURRENCY}`;
        },
    },
    objectUrlCacheLimit: {
        type: OptionType.NUMBER,
        default: DEFAULT_OBJECT_URL_CACHE_LIMIT,
        description: "How many recently viewed avatar images stay ready as in-memory object URLs (8–512). Visible thumbnails are kept regardless; closing the viewer releases them for eviction",
        isValid: (value: string) => {
            const count = Number(value);
            return (value !== "" && Number.isInteger(count)
                && count >= MIN_OBJECT_URL_CACHE_LIMIT
                && count <= MAX_OBJECT_URL_CACHE_LIMIT)
                || `Object URL cache must be a whole number from ${MIN_OBJECT_URL_CACHE_LIMIT} to ${MAX_OBJECT_URL_CACHE_LIMIT}`;
        },
    },
    hideSettingsTab: {
        type: OptionType.BOOLEAN,
        default: false,
        description: "Hide the separate AvatarHistory tab in Equicord settings. All settings stay reachable from the plugin card in Plugins",
    },
    trackSelf: {
        type: OptionType.BOOLEAN,
        default: true,
        description: "Automatically track your own avatar changes",
        onChange(value) {
            log.info(`Setting trackSelf → ${value ? "on" : "off"}`);
            trackSelfListener?.(value);
        },
    },
    trackFriends: {
        type: OptionType.BOOLEAN,
        default: false,
        description: "Automatically track avatar changes of all your friends",
        onChange(value) {
            log.info(`Setting trackFriends → ${value ? "on" : "off"}`);
            trackFriendsListener?.(value);
            pollSettingsChanged();
        },
    },
    pollTracked: {
        type: OptionType.BOOLEAN,
        default: true,
        description: "Periodically re-check tracked users' avatars in the background. If disabled, avatars of other tracked users only update when you view their profile",
        onChange(value) {
            log.info(`Setting pollTracked → ${value ? "on" : "off"}`);
            pollSettingsChanged();
        },
    },
    gatewaySync: {
        type: OptionType.BOOLEAN,
        default: true,
        description: "Also read avatars off Discord's gateway stream (USER_UPDATE, GUILD_MEMBER_UPDATE, MESSAGE_CREATE, PRESENCE_UPDATES): changes of tracked users are caught in the background, even for profiles you never open and messages you never scroll to. With this on, the Auto poll interval becomes a floor of 5 minutes — the sweep is a safety net for what events miss, not the primary source. With it off, none of these four events are read: the sweep, avatars the client renders, and your own avatar changes (trackSelf) are what remains",
        onChange(value) {
            log.info(`Setting gatewaySync → ${value ? "on" : "off"}`);
            pollSettingsChanged();
        },
    },
    downloadResolution: {
        type: OptionType.SELECT,
        options: [
            { label: "All (original resolution)", value: "all", default: true },
            { label: "1024×1024", value: "1024" },
            { label: "512×512", value: "512" },
            { label: "256×256", value: "256" },
            { label: "128×128", value: "128" },
            { label: "64×64", value: "64" },
        ],
        description: "Resolution used when downloading avatars (lightbox and gallery). All keeps the original stored/CDN resolution; a fixed size requests the matching Discord CDN size",
    },
    pollIntervalMode: {
        type: OptionType.SELECT,
        options: [
            { label: "Auto", value: "auto", default: true },
            { label: "Manual", value: "manual" },
        ],
        description: "How the background re-check interval is chosen. Auto (default) tunes it to the number of tracked users (30 s – 30 min); Manual lets you set a fixed interval",
        onChange(value) {
            // The one place the derived Auto value becomes a setting. Freeze the
            // interval actually in effect (gateway floor included), not the raw
            // pace — otherwise switching to Manual would silently un-slow the
            // sweep the gateway stream had taken over from.
            if (value === "manual") {
                const frozen = Math.round(autoPollIntervalMs(settings.store.trackFriends, settings.store.gatewaySync) / 1000);
                settings.store.pollIntervalSeconds = frozen;
                log.info(`Setting pollIntervalMode → manual, froze ${frozen}s`);
            } else {
                log.info("Setting pollIntervalMode → auto");
            }
            pollSettingsChanged();
        },
    },
    pollIntervalSeconds: {
        type: OptionType.NUMBER,
        default: DEFAULT_POLL_INTERVAL_SECONDS,
        description: "How often (in seconds) tracked users' avatars are re-checked in the background (30–1800 seconds)",
        hidden: () => settings.store.pollIntervalMode !== "manual",
        isValid: (value: string) => {
            const seconds = Number(value);
            return (value !== "" && Number.isFinite(seconds)
                && seconds >= MIN_POLL_INTERVAL_MS / 1000
                && seconds <= MAX_POLL_INTERVAL_MS / 1000)
                || "Interval must be between 30 and 1800 seconds";
        },
        onChange() {
            pollSettingsChanged();
        },
    },
});

export function migratePollIntervalSetting(): void {
    // Migrations go through the plain store: one markAsChanged() at the end
    // instead of a settings write per key. The one place we bypass the proxy.
    const stored = SettingsStore.plain.plugins.AvatarHistory as Record<string, unknown> | undefined;
    if (!stored) return;
    let changed = false;

    if (Object.hasOwn(stored, "pollIntervalMinutes")) {
        changed = true;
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
        changed = true;
        if (stored.pollIntervalAuto === false && typeof stored.pollIntervalMode !== "string") {
            stored.pollIntervalMode = "manual";
        }
        delete stored.pollIntervalAuto;
    }

    // Plain mutations bypass the settings proxy; persist only when something
    // actually migrated instead of rewriting settings on every plugin start.
    if (changed) SettingsStore.markAsChanged();
}
