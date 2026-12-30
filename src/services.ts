/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { UserStore } from "@api/Stores";
import { log } from "@utils/Logger";

import { migratePollIntervalSetting, settings } from "./settings";
import {
    flushHistory,
    invalidateStoreOperations,
    loadStore,
    markStoreUnloaded
} from "./store";
import {
    fillHistoryGaps,
    forgetAvatarEvidence,
    pullRecentFromServer,
    purgeInvalidRecords,
    recordUserAvatar,
    resetTrackingSession,
    resolvePollIntervalMs,
    startBackgroundSync,
    stopBackgroundSync
} from "./tracking";
import type { KnownUser } from "./tracking";

let storeLoaded = false;
let storeReady: Promise<boolean> | null = null;
/** In-flight shutdown flush; a fast stop->start waits for it before reading. */
let pendingShutdown: Promise<void> | null = null;
let generation = 0;

/** Runs `run` once the store has been read — immediately if it already has. */
export function whenStoreLoaded(run: () => void): void {
    const guarded = () => {
        try {
            run();
        } catch (e) {
            log.warn("whenStoreLoaded: deferred record failed", e);
        }
    };
    if (storeLoaded) {
        guarded();
        return;
    }
    const ready = storeReady;
    if (!ready) return;
    const gen = generation;
    void ready.then(loaded => {
        if (!loaded || gen !== generation || !storeLoaded) return;
        guarded();
    });
}

export function startAvatarHistory(): void {
    migratePollIntervalSetting();
    resetTrackingSession();

    log.info(
        `Config: trackSelf=${settings.store.trackSelf} trackFriends=${settings.store.trackFriends} `
        + `pollTracked=${settings.store.pollTracked} gatewaySync=${settings.store.gatewaySync} `
        + `poll=${settings.store.pollIntervalMode} ${Math.round(resolvePollIntervalMs() / 1000)}s`
    );

    const myGen = ++generation;
    storeLoaded = false;
    let resolveReady!: (loaded: boolean) => void;
    storeReady = new Promise<boolean>(r => resolveReady = r);

    const loadWithRetry = async (): Promise<boolean> => {
        for (let attempt = 0; attempt < 3; attempt++) {
            if (myGen !== generation) return false;
            try {
                const ok = await loadStore(attempt === 0 ? pendingShutdown ?? undefined : undefined);
                if (ok) return true;
                // A falsy result can mean a superseded load; do not retry past it.
                if (myGen !== generation) return false;
            } catch (e) {
                if (attempt === 2) throw e;
            }
            await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
        }
        return false;
    };
    const loading = loadWithRetry();
    startBackgroundSync(storeReady);

    let loaded = false;
    let selfRecord: Promise<void> | undefined;
    void loading.then(loadSucceeded => {
        if (!loadSucceeded || myGen !== generation) return;
        loaded = true;
        // The plugin can start before Phoenix has signed in (READY has not
        // arrived yet). Do not burn the one-shot gap fill on an empty user
        // store; the gateway READY handler runs it once the state is there.
        const self = UserStore.getCurrentUser();
        if (!self) return;
        if (settings.store.trackSelf && self.avatar) {
            selfRecord = recordUserAvatar(self as KnownUser)
                .catch(e => log.warn("Startup: failed to record own avatar", e));
        }
        void fillHistoryGaps().catch(e => log.warn("Startup gap fill failed", e));
    }).catch(e => {
        log.warn("Startup: failed to load avatar history; collectors remain paused", e);
    }).finally(() => {
        const usable = loaded && myGen === generation;
        if (usable) {
            storeLoaded = true;
            const self = UserStore.getCurrentUser();
            const startPull = () => {
                if (myGen === generation) void pullRecentFromServer();
            };
            if (selfRecord) void selfRecord.then(startPull);
            else startPull();
            // Self only: other users' records are still back-fill candidates,
            // and a purge would eat the ones whose CDN copy is already gone.
            if (self) {
                void purgeInvalidRecords(self.id, rec => forgetAvatarEvidence(self.id, rec.hash))
                    .catch(e => log.warn("Startup: failed to purge invalid avatars", e));
            }
        }
        resolveReady(usable);
    });
}

export async function stopAvatarHistory(): Promise<void> {
    generation++;
    const stopGeneration = generation;
    invalidateStoreOperations();
    storeLoaded = false;
    storeReady = null;
    log.info("Stopped");
    stopBackgroundSync();
    const shutdown = (pendingShutdown ? pendingShutdown.then(() => flushHistory()) : flushHistory())
        .catch(e => log.warn("Shutdown: failed to flush avatar history", e));
    pendingShutdown = shutdown;
    await shutdown;
    if (pendingShutdown === shutdown) pendingShutdown = null;
    if (generation === stopGeneration) markStoreUnloaded();
}
