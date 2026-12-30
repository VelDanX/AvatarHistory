/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";
import { User } from "@vencord/discord-types";
import { Constants, RelationshipStore, RestAPI, showToast, UserStore } from "@webpack/common";

import { avatarFormatsFor, buildAvatarUrlFallbacks } from "./cdnUrl";
import { AVATAR_ATTEMPT_LIMIT, AVATAR_ATTEMPT_TTL_MS, BLOB_FETCH_TIMEOUT_MS, CDN_RETRY_DELAY_MS, DEFAULT_POLL_INTERVAL_SECONDS, GAP_FILL_STAGGER_MS, MAX_POLL_INTERVAL_MS, MIN_POLL_INTERVAL_MS } from "./config";
import { autoPollIntervalMs, sweepTargetIds } from "./poll";
import { setPollSettingsListener, settings, setTrackFriendsListener, setTrackSelfListener } from "./settings";
import {
    type AvatarRecord,
    buildAvatarRecord,
    fetchAvatarBlob,
    getHistory,
    getStoreGeneration,
    getTrackedUsers,
    isStoreHydrated,
    isTracked,
    migrateBlobHash,
    recordAvatarSeen,
    resetAllHistory,
    sameHash,
    setLastSeen,
    setTracked,
    trackedUsers,
    updateRecord
} from "./store";
import { BackgroundSync } from "./sync/bgSync";
import { checkCdnFormat, purgeInvalidRecords } from "./sync/cdn";
import { markOwnRequest } from "./sync/ownRequests";
import { pullRecentFromServer } from "./sync/recentSync";
import { clearSeenAvatars } from "./sync/sniffer";

const log = new Logger("AvatarHistory");

let backgroundSync: BackgroundSync | null = null;

/**
 * Remembered attempts at recording a hash that is *not* in history yet. Only
 * the probing path consults it: a hash that made it into history is `known` on
 * the next event and skips this entirely.
 *
 * Eviction runs before the insert, so the key just claimed is never the one
 * dropped on the spot. Map order is insertion order, which is what makes the
 * cap an oldest-first one.
 */
const avatarAttempts = new Map<string, number>();

/**
 * Users whose last REST check failed, with an exponential retry deadline.
 * Without this, a deleted account or a transient failure stays at the head of
 * every sweep (its `lastSeenAt` never advances) and starves the rest of the
 * tracked set. The sweep filters these out until their deadline passes.
 */
const userRetryAfter = new Map<string, number>();
const userFailureCount = new Map<string, number>();

function delayedUserIds(now = Date.now()): (userId: string) => boolean {
    return userId => {
        const until = userRetryAfter.get(userId);
        if (until != null && until > now) return false;
        if (until != null) userRetryAfter.delete(userId);
        return true;
    };
}

function noteUserCheckOk(userId: string): void {
    userRetryAfter.delete(userId);
    userFailureCount.delete(userId);
}

function noteUserCheckFailed(userId: string): void {
    const failures = (userFailureCount.get(userId) ?? 0) + 1;
    userFailureCount.set(userId, failures);
    const delay = Math.min(30 * 60_000, 30_000 * 2 ** Math.min(failures - 1, 6));
    userRetryAfter.set(userId, Date.now() + delay);
}

function claimAvatarAttempt(userId: string, hash: string): boolean {
    const now = Date.now();
    const key = `${userId}:${hash}`;
    const last = avatarAttempts.get(key);
    if (last != null && now - last < AVATAR_ATTEMPT_TTL_MS) return false;

    if (avatarAttempts.size >= AVATAR_ATTEMPT_LIMIT) {
        for (const [staleKey, at] of avatarAttempts) {
            if (now - at >= AVATAR_ATTEMPT_TTL_MS) avatarAttempts.delete(staleKey);
        }
        while (avatarAttempts.size >= AVATAR_ATTEMPT_LIMIT) {
            const oldest = avatarAttempts.keys().next().value;
            if (oldest == null) break;
            avatarAttempts.delete(oldest);
        }
    }

    avatarAttempts.set(key, now);
    return true;
}

export function forgetAvatarAttempts(userId?: string, hash?: string): void {
    if (userId == null) {
        avatarAttempts.clear();
        return;
    }
    if (hash) {
        avatarAttempts.delete(`${userId}:${hash.toLowerCase()}`);
        return;
    }
    const prefix = `${userId}:`;
    for (const key of avatarAttempts.keys()) {
        if (key.startsWith(prefix)) avatarAttempts.delete(key);
    }
}

/** Forget every session-level "already handled" marker for a user. Called after
 *  an explicit history deletion: otherwise a deleted avatar cannot be captured
 *  again until the attempt TTL expires or the client restarts. */
export function forgetAvatarEvidence(userId: string, hash?: string): void {
    forgetAvatarAttempts(userId, hash);
    clearSeenAvatars(userId, hash);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

/** Fetches the 256px image bytes for same-image comparison. On the CDN a
 *  successful response allows CORS; a missing one rejects, which is enough for
 *  a comparison attempt (null = inconclusive). */
async function fetchAvatarBytesForCompare(
    userId: string,
    hash: string,
    preferredFormat: AvatarRecord["format"],
    avatarId?: string
): Promise<Uint8Array | null> {
    const formats = [preferredFormat, ...avatarFormatsFor(preferredFormat)]
        .filter((format, index, all) => all.indexOf(format) === index);
    // One shared deadline for the whole walk: each candidate used to get its
    // own 20 s timeout, so a dead CDN could hold a gateway event for minutes.
    const deadline = Date.now() + BLOB_FETCH_TIMEOUT_MS;
    for (const format of formats) {
        for (const url of buildAvatarUrlFallbacks(userId, hash, format, avatarId, [256])) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) return null;
            // A comparison request is still a plugin request: without this the
            // resource sweep would read it as the user's live avatar.
            markOwnRequest(url);
            const control = new AbortController();
            const timer = setTimeout(() => control.abort(), Math.min(BLOB_FETCH_TIMEOUT_MS, remaining));
            try {
                const res = await fetch(url, { credentials: "omit", signal: control.signal });
                if (!res.ok) continue;
                const bytes = new Uint8Array(await res.arrayBuffer());
                if (bytes.length) return bytes;
            } catch {
                // try the next candidate
            } finally {
                clearTimeout(timer);
            }
        }
    }
    return null;
}

export async function recordUserAvatar(user: User): Promise<void> {
    if (!user.avatar) return;
    const generation = getStoreGeneration();
    const rec = buildAvatarRecord(user.avatar);
    const known = getHistory(user.id).some(r => sameHash(r.hash, rec.hash));
    // checkCdnFormat is tri-state: false = confirmed missing, null = inconclusive
    // (record optimistically; purge cleans up later). A string names the format
    // that actually decoded, so it is stored instead of the preferred guess.
    let cdn = "known";
    if (!known) {
        // Claim before probing, or one dead hash turns every gateway event
        // from that user into a burst of CDN requests.
        if (!claimAvatarAttempt(user.id, rec.hash)) return;
        const formats = avatarFormatsFor(rec.format);
        let ok = await checkCdnFormat(user.id, rec.hash, formats);
        if (generation !== getStoreGeneration()) return;
        if (ok === false) {
            await new Promise(r => setTimeout(r, CDN_RETRY_DELAY_MS));
            if (generation !== getStoreGeneration()) return;
            ok = await checkCdnFormat(user.id, rec.hash, formats);
            if (generation !== getStoreGeneration()) return;
        }
        if (ok === false) {
            log.info(`Skipped avatar ${rec.hash}: rejected by Discord (not on CDN)`);
            return;
        }
        if (typeof ok === "string") rec.format = ok;
        cdn = ok === null ? "inconclusive" : "ok";

        // USER_UPDATE and similar events can carry a new avatar hash even when
        // the actual picture did not change (banner/nickname updates or a
        // canonical/spec twin). Compare the bytes with the current newest
        // record and replace its hash in place instead of adding a duplicate.
        const newest = getHistory(user.id)[0];
        if (newest && !sameHash(newest.hash, rec.hash)) {
            const newBytes = await fetchAvatarBytesForCompare(
                user.id,
                rec.hash,
                rec.format,
                undefined
            );
            if (generation !== getStoreGeneration()) return;
            if (newBytes) {
                // Compare the same CDN variant on both sides: a stored local
                // copy may be 1024/512px and must not be compared byte-wise
                // with the 256px CDN variant of the new hash.
                const oldBytes = await fetchAvatarBytesForCompare(
                    user.id,
                    newest.hash,
                    newest.format,
                    newest.avatarId
                );
                if (generation !== getStoreGeneration()) return;
                if (oldBytes && bytesEqual(oldBytes, newBytes)) {
                    const hadBlob = newest.hasBlob;
                    const migrated = hadBlob ? await migrateBlobHash(user.id, newest.hash, rec.hash) : true;
                    if (generation !== getStoreGeneration()) return;
                    updateRecord(user.id, newest, {
                        hash: rec.hash,
                        avatarId: undefined,
                        format: hadBlob ? newest.format : rec.format,
                        size: hadBlob ? newest.size : rec.size,
                        width: hadBlob ? newest.width : rec.width,
                        height: hadBlob ? newest.height : rec.height,
                        ...(hadBlob && !migrated ? { hasBlob: false } : {}),
                    });
                    setLastSeen(user.id);
                    const live = getHistory(user.id)[0];
                    if (live && !live.hasBlob) void fetchAvatarBlob(user.id, live);
                    log.info(`Updated current avatar hash for ${user.id} from ${newest.hash} to ${rec.hash} (same image)`);
                    return;
                }
            }
        }
    }
    await recordAvatarSeen(user.id, rec);
    if (generation !== getStoreGeneration()) return;
    // A hash seen on a live user object is a confirmation, new or known.
    setLastSeen(user.id);
    // Only a hash that was not in the history before is worth a line — the
    // "already known" path runs on every other gateway event of that user.
    if (!known) log.info(`Recorded avatar ${rec.hash} for ${user.id} (fmt=${rec.format}, cdn=${cdn})`);
    const newest = getHistory(user.id)[0];
    // The copy is already on disk; reading it back from IndexedDB on every
    // event (CURRENT_USER_UPDATE fires for its own user) is pure churn.
    if (newest && !newest.hasBlob) void fetchAvatarBlob(user.id, newest);
}

export function shouldTrack(userId: string): boolean {
    // Self is decided by the toggle alone, before the tracked set is consulted:
    // startAvatarHistory() adds self and nothing removed it again, so an
    // `isTracked()` shortcut made the toggle a one-way switch.
    const self = UserStore.getCurrentUser();
    if (self && userId === self.id) return settings.store.trackSelf;
    if (isTracked(userId)) return true;
    return settings.store.trackFriends && RelationshipStore.isFriend(userId);
}

export function isAnyTrackingActive(): boolean {
    if (settings.store.trackSelf || settings.store.trackFriends) return true;
    const self = UserStore.getCurrentUser();
    for (const id of trackedUsers) {
        if (!self || id !== self.id) return true;
    }
    return false;
}

/** Background sweep interval, ms. Pure function of the settings: the Auto value
 *  is derived (poll.ts) and never written back, so `pollIntervalSeconds` stays
 *  the user's own number. Manual intervals are clamped to the same 30 s – 30 min
 *  safety range: the settings validator rejects outliers, but an older stored
 *  value can still be unsafe and setTimeout overflows fire immediately.
 *  Exported for the startup config line in services.ts. */
export function resolvePollIntervalMs(): number {
    const clamp = (ms: number): number => Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, ms));
    if (settings.store.pollIntervalMode === "manual") {
        const seconds = Number(settings.store.pollIntervalSeconds);
        // Clamp manual values too: old stores can contain 0, Infinity or a
        // value whose milliseconds overflow setTimeout (which fires almost
        // immediately), turning the sweep into a request loop.
        const safeSeconds = Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_POLL_INTERVAL_SECONDS;
        return clamp(safeSeconds * 1000);
    }
    return clamp(autoPollIntervalMs(settings.store.trackFriends, settings.store.gatewaySync));
}

async function getSweepIds(): Promise<string[]> {
    if (!settings.store.pollTracked) return [];
    return sweepTargetIds(settings.store.trackFriends).filter(delayedUserIds());
}

let gapFillPromise: Promise<void> | null = null;
let gapFillToken = 0;
let gapFillAgain = false;

export function fillHistoryGaps(): Promise<void> {
    if (gapFillPromise) {
        // A trackFriends toggle can land while the startup pass is still walking
        // a different target set; queue another pass and let the caller await
        // the same chain instead of joining a stale one.
        gapFillAgain = true;
        return gapFillPromise;
    }
    const token = ++gapFillToken;
    const run = (async () => {
        try {
            do {
                gapFillAgain = false;
                await runGapFill();
            } while (gapFillAgain);
        } finally {
            if (gapFillToken === token) gapFillPromise = null;
        }
    })();
    gapFillPromise = run;
    return run;
}

async function runGapFill(): Promise<void> {
    const generation = getStoreGeneration();
    const self = UserStore.getCurrentUser();
    const ids = new Set(await getTrackedUsers());
    if (generation !== getStoreGeneration()) return;
    if (settings.store.trackFriends) {
        for (const id of RelationshipStore.getFriendIDs()) ids.add(id);
    }
    for (const id of ids) {
        if (generation !== getStoreGeneration()) return;
        if (self && id === self.id) continue;
        const user = UserStore.getUser(id);
        if (!user || user.avatar === undefined) continue;
        if (user.avatar === null) {
            // Default avatar = a confirmed current state, not "unknown".
            setLastSeen(id);
            continue;
        }
        // Skipping the call (and the stagger) keeps startup free: 300ms per
        // already-known user is ~90s of no-op work on a 300-friend list.
        const newest = getHistory(id)[0];
        if (newest?.hash && sameHash(newest.hash, user.avatar)) {
            setLastSeen(id);
            continue;
        }
        await recordUserAvatar(user);
        if (generation !== getStoreGeneration()) return;
        await new Promise(r => setTimeout(r, GAP_FILL_STAGGER_MS));
    }
}

export async function resetAndResync(): Promise<void> {
    const self = UserStore.getCurrentUser();
    const requestedGeneration = getStoreGeneration();
    await resetAllHistory();
    const generation = getStoreGeneration();
    // resetAllHistory advances exactly once. Any further advance means a stop,
    // restart or newer reset superseded this operation while it was deleting.
    if (generation !== requestedGeneration + 1) return;
    // The attempt ledger outlives a reset: without clearing it, the same
    // user+hash would be silently skipped for up to AVATAR_ATTEMPT_TTL_MS
    // right after the history it guarded was erased. resetAllHistory cannot
    // reach it (different module), so it is cleared here, next to the reset.
    avatarAttempts.clear();
    userRetryAfter.clear();
    userFailureCount.clear();
    // Same for the sniffer's dedupe set.
    clearSeenAvatars();
    showToast({ text: "AvatarHistory: history cleared", variant: "success" });
    if (settings.store.trackSelf && self) {
        // resetAllHistory also cleared the tracked set — no need to re-add self
        // there: shouldTrack() decides self from trackSelf alone.
        if (self.avatar) {
            try {
                await recordUserAvatar(self);
            } catch (e) {
                log.warn("Post-reset: failed to record own avatar", e);
            }
            if (generation !== getStoreGeneration()) return;
        }
        const added = await pullRecentFromServer();
        if (generation !== getStoreGeneration()) return;
        void purgeInvalidRecords(self.id, undefined, rec => {
            forgetAvatarAttempts(self.id, rec.hash);
            clearSeenAvatars(self.id, rec.hash);
        }).catch(e => log.warn("Post-reset purge failed", e));
        if (added) showToast({ text: `AvatarHistory: ${added} recent avatar(s) restored`, variant: "success" });
    }
}

/** Re-checks one user against the API. Returns true to abort the batch
 *  (rate limited; BackgroundSync.pause() already invoked). */
export async function checkUserOnServer(userId: string): Promise<boolean> {
    if (!shouldTrack(userId)) return false;
    const generation = getStoreGeneration();
    try {
        const res: any = await RestAPI.get({ url: Constants.Endpoints.USER(userId) });
        if (generation !== getStoreGeneration()) return false;
        if (res?.status === 429) return onRateLimited(res);

        const user = res?.body ?? res;
        if (!user || user.id !== userId || user.avatar === undefined) {
            // A malformed 200 cannot confirm anything; back it off like a
            // transport error so it does not monopolize every sweep.
            noteUserCheckFailed(userId);
            return false;
        }
        if (user.avatar === null) {
            // Default avatar is a valid current state. Advancing the watermark
            // keeps this user from permanently occupying the stale head of the
            // queue.
            noteUserCheckOk(userId);
            setLastSeen(userId);
            return false;
        }
        if (typeof user.avatar !== "string" || !user.avatar) {
            noteUserCheckFailed(userId);
            return false;
        }

        const newest = getHistory(userId)[0];
        if (newest && sameHash(newest.hash, user.avatar)) {
            noteUserCheckOk(userId);
            setLastSeen(userId);
            return false;
        }

        // Record directly — no synthetic USER_UPDATE dispatch into Flux.
        // Awaited: this catch is the only thing that can log and count a
        // failing record, so a fire-and-forget rejection would slip past it
        // entirely and the sweep would report a clean batch.
        await recordUserIfChanged(user);
        noteUserCheckOk(userId);
        return false;
    } catch (e) {
        // Discord's REST layer *rejects* on error statuses rather than resolving
        // with them, so a 429 lands here and not on the branch above — both paths
        // must handle it, or every remaining user earns a 429 of its own.
        const err = e as { status?: number; body?: { retry_after?: number; } } | undefined;
        if (generation !== getStoreGeneration()) return false;
        if (err?.status === 429) return onRateLimited(err);
        noteUserCheckFailed(userId);
        // Re-throw: the caller (BackgroundSync) logs and counts it. Swallowing it
        // here made `Sweep done` report `0 error(s)` for a batch that had failed
        // entirely — seen live: 27/27 checks, "0 error(s)".
        throw e;
    }
}

/** Shared 429 handling: pause the sweep instead of sleeping in the loop, and tell the caller to abandon the batch. */
function onRateLimited(payload: { body?: { retry_after?: number; } }): true {
    const requested = Number(payload?.body?.retry_after);
    // Respect Discord's retry_after, including fractional values; cap only an
    // absurd deadline. A malformed value must not turn into a NaN pause.
    const waitSeconds = Number.isFinite(requested) && requested > 0
        ? Math.min(requested, 15 * 60)
        : 5;
    backgroundSync?.pause(waitSeconds * 1000);
    return true;
}

/**
 * Records a user only if their avatar hash is not the newest one we have.
 *
 * Returns the recording promise so a caller that awaits it — the sweep, which
 * has a catch to feed its error count — actually observes the outcome. It used
 * to be `void` with a bare `void recordUserAvatar(...)` inside, so `await`ing
 * it here awaited `undefined` and a failed record reached nobody: no log, no
 * `Sweep done … error(s)` count, and an unhandled rejection in every
 * fire-and-forget caller.
 *
 * The early returns resolve to `undefined` rather than a promise; awaiting
 * `undefined` is fine, and the return type stays `Promise<void> | undefined`
 * so callers are forced to notice whether there is anything to await.
 */
export function recordUserIfChanged(user?: Partial<User>): Promise<void> | undefined {
    if (!user || typeof user.id !== "string") return;
    if (user.avatar === undefined) return;
    if (!shouldTrack(user.id)) return;
    // A live object with `avatar: null` confirms the default avatar. Keep the
    // watermark current so the sweep does not keep re-checking this user.
    if (user.avatar === null) {
        setLastSeen(user.id);
        return;
    }
    if (typeof user.avatar !== "string") return;
    const newest = getHistory(user.id)[0];
    if (newest && sameHash(newest.hash, user.avatar)) {
        setLastSeen(user.id);
        return;
    }
    return recordUserAvatar(user as User);
}

export function startBackgroundSync(ready: Promise<boolean>): void {
    if (backgroundSync) return;
    // Retry deadlines belong to one plugin session; a restart deserves a fresh
    // attempt for every user.
    userRetryAfter.clear();
    userFailureCount.clear();
    backgroundSync = new BackgroundSync(
        ready,
        getSweepIds,
        checkUserOnServer,
        resolvePollIntervalMs,
    );
    setPollSettingsListener(() => backgroundSync?.reschedule());
    setTrackFriendsListener(on => {
        if (!on || !isStoreHydrated()) return;
        void fillHistoryGaps().catch(e => log.warn("Enabling trackFriends: gap fill failed", e));
    });
    setTrackSelfListener(on => {
        const self = UserStore.getCurrentUser();
        if (!self) return;
        if (on) {
            if (self.avatar && isStoreHydrated()) {
                void recordUserAvatar(self).catch(e =>
                    log.warn("Enabling trackSelf: failed to record own avatar", e));
            }
        } else {
            // Drop a stale self entry left by older versions.
            void setTracked(self.id, false).catch(e =>
                log.warn("Disabling trackSelf: failed to clean tracked set", e));
        }
    });
    backgroundSync.start();
}

export function stopBackgroundSync(): void {
    setPollSettingsListener(null);
    setTrackSelfListener(null);
    setTrackFriendsListener(null);
    gapFillAgain = false;
    gapFillToken++;
    gapFillPromise = null;
    backgroundSync?.stop();
    backgroundSync = null;
}
