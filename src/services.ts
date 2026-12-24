/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";
import { UserStore } from "@webpack/common";

import { migratePollIntervalSetting, settings } from "./settings";
import { clearBlobUrls, flushHistory, invalidateStoreOperations, loadStore, markStoreUnloaded } from "./store";
import { purgeInvalidRecords } from "./sync/cdn";
import { startGatewayTracking, stopGatewayTracking } from "./sync/gateway";
import { pullRecentFromServer } from "./sync/recentSync";
import { clearSeenAvatars, startRecentSync, stopRecentSync } from "./sync/sniffer";
import {
    fillHistoryGaps,
    forgetAvatarAttempts,
    isAnyTrackingActive,
    recordUserAvatar,
    resolvePollIntervalMs,
    shouldTrack,
    startBackgroundSync,
    stopBackgroundSync
} from "./tracking";

const log = new Logger("AvatarHistory");

/**
 * Whether loadStore() has finished reading. Flux events of a *started* plugin
 * arrive while the read is still in flight, and persistHistory() writes the
 * whole history object: a record written in that window is either clobbered
 * by the pending read, or the read is served a payload containing nothing but
 * that one user and the rest of the history is overwritten with it. The
 * gateway listeners gate on this, and so do the two flux handlers left in
 * index.tsx (CURRENT_USER_UPDATE and GUILD_MEMBERS_CHUNK_BATCH — the latter is
 * the event most likely to land here, since it fires as the member chunks of
 * a (re)connect arrive).
 */
let storeLoaded = false;
let storeReady: Promise<boolean> | null = null;
/** In-flight shutdown flush; a fast stop→start waits for it before reading. */
let pendingShutdown: Promise<void> | null = null;

/**
 * Bumped by every startAvatarHistory() and stopAvatarHistory(). It is what
 * makes the readiness gate survive a restart: a stop() reopens the window this
 * gate protects (the next start() has its own loadStore() in flight again), so
 * a store bootstrap or a whenStoreLoaded() callback belonging to a superseded
 * start() must be dropped instead of flipping storeLoaded or landing its record
 * on a store the fresh start() has not (re)loaded yet.
 */
let generation = 0;

/** Runs `run` once the store has been read — immediately if it already has.
 *  A deferred callback is dropped if the plugin is stopped or restarted before
 *  the store of *its* generation finished reading, and a synchronous throw in
 *  `run` is caught here: a deferred run has no plugin-manager try/catch around
 *  it, so an escaped throw would surface only as an unhandled rejection. */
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
    // A null storeReady means start() has not run yet: there is no store to
    // wait on and none to write through, so drop rather than fire blind.
    if (!ready) return;
    const gen = generation;
    void ready.then(loaded => {
        if (!loaded || gen !== generation || !storeLoaded) return;
        guarded();
    });
}

/** Owns the plugin's background machinery: settings migration, the sniffer, the
 *  periodic sweep and the one-time store bootstrap. */
export function startAvatarHistory(): void {
    migratePollIntervalSetting();
    // Attempt markers are session-scoped. A restart re-opens every capture path;
    // keeping old claims would silently skip the same user+hash for up to five
    // minutes after the plugin was re-enabled.
    forgetAvatarAttempts();

    log.info(
        `Config: trackSelf=${settings.store.trackSelf} trackFriends=${settings.store.trackFriends} `
        + `pollTracked=${settings.store.pollTracked} gatewaySync=${settings.store.gatewaySync} `
        + `poll=${settings.store.pollIntervalMode} ${Math.round(resolvePollIntervalMs() / 1000)}s`
    );

    // Distinct generation for this start(); a stop()/restart bumps `generation`
    // to supersede this bootstrap and everything it deferred.
    const myGen = ++generation;
    storeLoaded = false;
    let resolveReady!: (loaded: boolean) => void;
    storeReady = new Promise<boolean>(r => resolveReady = r);

    // Start the read before any collector can capture the store generation.
    // In particular, startRecentSync immediately scans avatars already on
    // screen; their wait on storeReady must not mistake this same load for a
    // reset/restart and discard the whole initial scan.
    const loading = loadStore(pendingShutdown ?? undefined);
    startRecentSync(isAnyTrackingActive, storeReady, shouldTrack);
    startBackgroundSync(storeReady);
    // Taps the WebSocket the client already holds; gated on storeReady inside.
    startGatewayTracking(storeReady);

    let loaded = false;
    let selfRecord: Promise<void> | undefined;
    void loading.then(loadSucceeded => {
        // A stop() (or a fast stop→start) supersedes this bootstrap before the
        // read finishes: skip recording self and back-filling gaps into a store
        // the next start() has not (re)loaded yet.
        if (!loadSucceeded || myGen !== generation) return;
        loaded = true;
        if (settings.store.trackSelf) {
            const self = UserStore.getCurrentUser();
            if (self?.avatar) {
                // recordUserAvatar can reject (the store write inside it) and
                // nothing else awaits it, so the chain ends in a catch — otherwise
                // a failed startup record would surface as an unhandled rejection.
                selfRecord = recordUserAvatar(self)
                    .catch(e => log.warn("Startup: failed to record own avatar", e));
            }
        }
        void fillHistoryGaps().catch(e => log.warn("Startup gap fill failed", e));
    }).catch(e => {
        // A failed read must never unlock collectors: their first write could
        // replace a perfectly good on-disk history with an empty in-memory one.
        log.warn("Startup: failed to load avatar history; collectors remain paused", e);
    }).finally(() => {
        const usable = loaded && myGen === generation;
        if (usable) {
            storeLoaded = true;
            const self = UserStore.getCurrentUser();
            // Wait for the startup self record before pulling /users/@me/avatars:
            // otherwise the newest archive entry can be recorded as a twin duplicate.
            const startPull = () => {
                if (myGen === generation) void pullRecentFromServer();
            };
            if (selfRecord) void selfRecord.then(startPull);
            else startPull();
            // Self only: other users' records are still back-fill candidates,
            // and purgeInvalidRecords would eat the ones whose CDN copy is
            // already gone.
            if (self) void purgeInvalidRecords(self.id, undefined, rec => {
                forgetAvatarAttempts(self.id, rec.hash);
                clearSeenAvatars(self.id, rec.hash);
            }).catch(e => log.warn("Startup: failed to purge invalid avatars", e));
        }
        // Resolve both success and failure so superseded waiters can retire.
        // Every consumer checks the boolean and stays paused on a failed read.
        resolveReady(usable);
    });
}

export async function stopAvatarHistory(): Promise<void> {
    // Supersede any store bootstrap still in flight and drop everything
    // whenStoreLoaded() deferred. A restart reopens the exact window this gate
    // protects, so bumping the generation here is what stops a stale record or
    // a superseded bootstrap tail from landing on the store the next start()
    // has not reloaded yet.
    generation++;
    const stopGeneration = generation;
    invalidateStoreOperations();
    storeLoaded = false;
    storeReady = null;
    log.info("Stopped");
    stopGatewayTracking();
    stopRecentSync();
    stopBackgroundSync();
    clearBlobUrls();
    // A sweep may have touched the store moments before shutdown. The plugin
    // manager does not await stop(), so catch here as well as awaiting: a failed
    // flush must still have an owner and leave the rest of stop() completed.
    // A quick stop→start chains its loadStore() behind this promise.
    // Call flushHistory() synchronously when nothing else is pending: a fast
    // stop→start runs immediately after this stop returns, and loadStore()
    // marks the store unhydrated right away — the flush must already have
    // queued its write by then. A second stop chains behind the first.
    const shutdown = (pendingShutdown ? pendingShutdown.then(() => flushHistory()) : flushHistory())
        .catch(e => log.warn("Shutdown: failed to flush avatar history", e));
    pendingShutdown = shutdown;
    await shutdown;
    if (pendingShutdown === shutdown) pendingShutdown = null;
    // Only after the final flush, and only if a quick stop→start has not already
    // begun: marking the newer lifecycle unloaded would block all its writes.
    if (generation === stopGeneration) markStoreUnloaded();
}
