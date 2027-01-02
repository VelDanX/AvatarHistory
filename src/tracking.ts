/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { RestAPI } from "@api/RestAPI";
import { RelationshipStore, UserStore } from "@api/Stores";
import { getCachedUser } from "@api/Users";
import { log } from "@utils/Logger";
import { showToast } from "@utils/native";

import { BackgroundSync } from "./sync/bgSync";
import { ensureAvatarBlob, migrateBlobAfterHashChange } from "./store/blobs";
import { avatarFormatsFor, buildAvatarUrl, buildAvatarUrlFallbacks } from "./cdnUrl";
import { bytesEqual, fetchImageBytes, parseImageDimensions } from "./sync/image";
import {
    AVATAR_ATTEMPT_LIMIT,
    AVATAR_ATTEMPT_TTL_MS,
    CDN_RETRY_DELAY_MS,
    DEFAULT_POLL_INTERVAL_SECONDS,
    GAP_FILL_STAGGER_MS,
    MAX_POLL_INTERVAL_MS,
    MIN_POLL_INTERVAL_MS
} from "./config";
import { autoPollIntervalMs, sweepTargetIds } from "./poll";
import { setPollSettingsListener, setTrackFriendsListener, setTrackSelfListener, settings } from "./settings";
import {
    getHistory,
    getStoreGeneration,
    isStoreHydrated,
    isTracked,
    listTrackedUsers,
    recordAvatarSeen,
    removeRecord,
    resetAllHistory,
    setLastSeen,
    setTracked,
    updateRecord
} from "./store";
import { buildAvatarRecord, formatFromHash, sameHash } from "./store/types";
import type { AvatarFormat, AvatarRecord } from "./store/types";
import {
    allFriendIds,
    isFriendOfAccount,
    isFriendOfAnyAccount,
    isKnownSelf,
    isSelfOfAccount,
    knownAccountIds,
    knownUser
} from "./relationshipModel";

export interface KnownUser {
    id: string;
    username?: string;
    global_name?: string | null;
    globalName?: string | null;
    avatar?: string | null;
    [key: string]: any;
}

export interface RecentEntry {
    avatarId?: string;
    hash: string;
}

const HASH_RE = /^(a_)?[0-9a-f]{32}$/i;
const AVATAR_ID_RE = /^\d{15,21}$/;
const AVATAR_HASH_RE = /^(a_)?[0-9a-f]{32}$/i;
const STORE_CAPTURE_THROTTLE_MS = 60_000;

let backgroundSync: BackgroundSync | null = null;

/** Last logged platform-unavailable error, so a broken host is reported once. */
let fetchUnavailable = false;
let fetchUnavailableLogged = false;
let restUnavailable = false;
let restUnavailableLogged = false;

const avatarAttempts = new Map<string, number>();
const userRetryAfter = new Map<string, number>();
const userFailureCount = new Map<string, number>();
const storeCaptureAt = new Map<string, number>();

interface CdnProbe {
    format: AvatarFormat;
    bytes: Uint8Array;
    size: number;
    width: number;
    height: number;
}

const pendingCdnChecks = new Map<string, Promise<CdnProbe | false | null>>();

function sleep(ms: number): Promise<void> {
    return new Promise(r => setTimeout(r, ms));
}

function isPlatformUnavailableError(e: unknown): boolean {
    const text = e instanceof Error ? e.message : String((e as { message?: string } | undefined)?.message ?? e ?? "");
    return /not available on this platform/i.test(text) || /RestAPI is not available/i.test(text);
}

/** One-time check whether this host exposes REST; the first rejection with the
 *  platform message flips it and pauses the background sweep. */
function noteRestUnavailable(): void {
    restUnavailable = true;
    if (!restUnavailableLogged) {
        restUnavailableLogged = true;
        log.info("Discord API (REST) is not available on this platform yet; background checks and recent sync are disabled");
    }
    backgroundSync?.stop();
}

export function resolveKnownUser(userId: string): KnownUser | undefined {
    if (typeof userId !== "string" || !userId) return undefined;
    const fromGateway = knownUser(userId);
    if (fromGateway) return fromGateway as KnownUser;
    try {
        const me = UserStore.getCurrentUser();
        if (me?.id === userId && me.avatar !== undefined) return me as KnownUser;
    } catch { }
    try {
        const user = UserStore.getUser(userId);
        if (user?.avatar !== undefined) return user as KnownUser;
    } catch { }
    try {
        const rel = RelationshipStore.getRelationship(userId);
        if (rel?.user?.avatar !== undefined) return rel.user as KnownUser;
    } catch { }
    try {
        for (const rel of RelationshipStore.getFriends()) {
            const id = typeof rel?.id === "string" ? rel.id : rel?.user?.id;
            if (id === userId && rel?.user?.avatar !== undefined) return rel.user as KnownUser;
        }
    } catch { }
    try {
        const cached = getCachedUser(userId);
        if (cached) {
            return {
                id: cached.id,
                username: cached.username,
                global_name: cached.globalName,
                avatar: cached.avatar
            };
        }
    } catch { }
    return undefined;
}

export function isFriend(userId: string): boolean {
    if (isFriendOfAnyAccount(userId)) return true;
    // Once gateway READY data has populated at least one account, the model is
    // authoritative and the host-wide RelationshipStore is unreliable under
    // multi-account. Only fall back before the first READY.
    if (knownAccountIds().length > 0) return false;
    try {
        const rel = RelationshipStore.getRelationship(userId);
        if (rel) return Number(rel.type) === 1;
    } catch { }
    try {
        return RelationshipStore.getFriends().some(rel => {
            const id = typeof rel?.id === "string" ? rel.id : rel?.user?.id;
            return id === userId;
        });
    } catch {
        return false;
    }
}

export function shouldTrack(userId: string, accountId?: string): boolean {
    if (!userId) return false;
    if (isSelfOfAccount(accountId, userId)) return settings.store.trackSelf;
    if (isTracked(userId)) return true;
    if (!settings.store.trackFriends) return false;
    if (accountId && isFriendOfAccount(accountId, userId)) return true;
    // An account whose READY has populated the model is authoritative for that
    // account: do not fall back to another account's friend list.
    if (accountId && knownAccountIds().includes(accountId)) return false;
    return isFriend(userId);
}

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
    const key = `${userId}:${hash.toLowerCase()}`;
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

export function forgetAvatarEvidence(userId: string, hash?: string): void {
    forgetAvatarAttempts(userId, hash);
}

export function resetTrackingSession(): void {
    avatarAttempts.clear();
    userRetryAfter.clear();
    userFailureCount.clear();
    storeCaptureAt.clear();
    pendingCdnChecks.clear();
    recentPull = null;
    gapFillPromise = null;
    gapFillAgain = false;
    gapFillToken++;
    fetchUnavailable = false;
    fetchUnavailableLogged = false;
    restUnavailable = false;
    restUnavailableLogged = false;
}

async function probeImageUrl(url: string): Promise<Uint8Array | false | null> {
    if (fetchUnavailable) return null;
    try {
        const res = await fetch(url, { method: "GET" });
        if (res.ok) {
            const bytes = await res.bytes();
            return bytes && bytes.length ? bytes : null;
        }
        if (res.status === 404 || res.status === 400) return false;
        return null;
    } catch (e) {
        if (isPlatformUnavailableError(e)) {
            fetchUnavailable = true;
            if (!fetchUnavailableLogged) {
                fetchUnavailableLogged = true;
                log.info("CDN checks are not available on this platform yet; recording avatars without probing");
            }
        }
        return null;
    }
}

/** Tri-state CDN probe that also keeps the 256px image bytes and its header
 *  dimensions: format/metadata validation and same-image comparison use one
 *  request per candidate instead of separate HEAD and GET calls. */
async function probeCdnAvatar(
    userId: string,
    hash: string,
    formats: AvatarFormat[],
    avatarId?: string
): Promise<CdnProbe | false | null> {
    if (fetchUnavailable) return null;
    const key = `${userId}:${hash}:${avatarId ?? ""}:${formats.join(",")}`;
    const existing = pendingCdnChecks.get(key);
    if (existing) return existing;
    let promise!: Promise<CdnProbe | false | null>;
    promise = (async () => {
        for (const fmt of formats) {
            const urls = avatarId
                ? [buildAvatarUrl(userId, hash, fmt, 256, avatarId), buildAvatarUrl(userId, hash, fmt, 256)]
                : [buildAvatarUrl(userId, hash, fmt, 256)];
            for (const url of urls) {
                const bytes = await probeImageUrl(url);
                if (bytes === false) continue;
                if (bytes === null) return null;
                const dims = parseImageDimensions(bytes, fmt);
                return {
                    format: fmt,
                    bytes,
                    size: bytes.length,
                    width: dims?.width ?? 0,
                    height: dims?.height ?? 0
                };
            }
        }
        return false as const;
    })().finally(() => {
        if (pendingCdnChecks.get(key) === promise) pendingCdnChecks.delete(key);
    });
    pendingCdnChecks.set(key, promise);
    return promise;
}

/** Tri-state CDN check: format string = confirmed image, false = confirmed
 *  missing, null = inconclusive (or fetch is unavailable on this host). */
export async function checkCdnFormat(
    userId: string,
    hash: string,
    formats: AvatarFormat[],
    avatarId?: string
): Promise<AvatarFormat | false | null> {
    const probe = await probeCdnAvatar(userId, hash, formats, avatarId);
    return probe === false || probe === null ? probe : probe.format;
}

async function fetchAvatarBytesForCompare(
    userId: string,
    hash: string,
    preferredFormat: AvatarFormat,
    avatarId?: string
): Promise<Uint8Array | null> {
    const formats: AvatarFormat[] = [preferredFormat, ...avatarFormatsFor(formatFromHash(hash))]
        .filter((fmt, i, all) => all.indexOf(fmt) === i);
    // One shared deadline for the whole walk: each candidate had its own 20 s
    // timeout, so a dead CDN could hold a gateway event for minutes.
    const deadline = Date.now() + 20_000;
    for (const format of formats) {
        const urls = buildAvatarUrlFallbacks(userId, hash, format, avatarId, [256]);
        for (const url of urls) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) return null;
            const bytes = await fetchImageBytes(url, remaining);
            if (bytes) return bytes;
        }
    }
    return null;
}

export async function recordUserAvatar(user: KnownUser): Promise<void> {
    // Gateway payloads are external data: a missing id or a malformed avatar
    // hash must not build a CDN URL or enter the store.
    if (!user || typeof user.id !== "string" || !user.id) return;
    if (typeof user.avatar !== "string" || !AVATAR_HASH_RE.test(user.avatar)) return;
    const generation = getStoreGeneration();
    const rec = buildAvatarRecord(user.avatar);
    const known = getHistory(user.id).some(r => sameHash(r.hash, rec.hash));
    let cdn = "known";
    if (!known) {
        if (!claimAvatarAttempt(user.id, rec.hash)) return;
        const formats = avatarFormatsFor(rec.format);
        let probe = await probeCdnAvatar(user.id, rec.hash, formats);
        if (generation !== getStoreGeneration()) return;
        if (probe === false) {
            await sleep(CDN_RETRY_DELAY_MS);
            if (generation !== getStoreGeneration()) return;
            probe = await probeCdnAvatar(user.id, rec.hash, formats);
            if (generation !== getStoreGeneration()) return;
        }
        if (probe === false) {
            log.info(`Skipped avatar ${rec.hash}: rejected by Discord (not on CDN)`);
            return;
        }
        if (probe) {
            rec.format = probe.format;
            rec.size = probe.size;
            rec.width = probe.width;
            rec.height = probe.height;

            // USER_UPDATE (and other events) can carry a new avatar hash even
            // when only a banner/nickname changed and the picture is the same
            // (Discord also serves canonical/spec twin hashes). Compare the
            // actual CDN bytes and replace the current record's hash in place
            // instead of recording a duplicate history entry.
            const newest = getHistory(user.id)[0];
            if (newest && !sameHash(newest.hash, rec.hash)) {
                const oldBytes = await fetchAvatarBytesForCompare(
                    user.id,
                    newest.hash,
                    probe.format,
                    newest.avatarId
                );
                if (generation !== getStoreGeneration()) return;
                if (oldBytes && bytesEqual(oldBytes, probe.bytes)) {
                    const hadBlob = newest.hasBlob;
                    const migrated = migrateBlobAfterHashChange(user.id, newest, rec.hash, newest.format);
                    const keepOld = hadBlob && migrated;
                    updateRecord(user.id, newest, {
                        hash: rec.hash,
                        avatarId: undefined,
                        format: keepOld ? newest.format : rec.format,
                        size: keepOld ? newest.size : rec.size,
                        width: keepOld ? newest.width : rec.width,
                        height: keepOld ? newest.height : rec.height,
                        ...(hadBlob && !migrated ? { hasBlob: false } : {})
                    });
                    setLastSeen(user.id);
                    const live = getHistory(user.id)[0];
                    if (live && !live.hasBlob) void ensureAvatarBlob(user.id, live);
                    log.info(
                        `Updated current avatar hash for ${user.id} from ${newest.hash} to ${rec.hash} (same image)`
                    );
                    return;
                }
            }
        }
        cdn = probe === null ? "inconclusive" : "ok";
    }
    await recordAvatarSeen(user.id, rec);
    if (generation !== getStoreGeneration()) return;
    setLastSeen(user.id);
    if (!known) log.info(`Recorded avatar ${rec.hash} for ${user.id} (fmt=${rec.format}, cdn=${cdn})`);
    const newest = getHistory(user.id)[0];
    if (newest && sameHash(newest.hash, rec.hash) && !newest.hasBlob) void ensureAvatarBlob(user.id, newest);
}

async function recordAvatarHash(userId: string, hash: string, avatarId?: string, timestamp?: number): Promise<boolean> {
    const normalized = hash.toLowerCase();
    const generation = getStoreGeneration();
    const rec = buildAvatarRecord(normalized, avatarId, timestamp);
    const known = getHistory(userId).find(r => sameHash(r.hash, rec.hash));
    if (known) {
        if (!avatarId) setLastSeen(userId);
        if (avatarId && known.avatarId !== avatarId) {
            updateRecord(userId, known, { avatarId });
        }
        if (!known.hasBlob) void ensureAvatarBlob(userId, known);
        return false;
    }
    const probe = await probeCdnAvatar(userId, normalized, avatarFormatsFor(rec.format), avatarId);
    if (generation !== getStoreGeneration()) return false;
    if (probe === false) {
        log.info(`Skipped avatar ${rec.hash} for ${userId}: rejected by Discord (not on CDN)`);
        return false;
    }
    if (probe) {
        rec.format = probe.format;
        rec.size = probe.size;
        rec.width = probe.width;
        rec.height = probe.height;
    }
    await recordAvatarSeen(userId, rec);
    if (generation !== getStoreGeneration()) return false;
    if (!avatarId) setLastSeen(userId);
    const newest = getHistory(userId)[0];
    if (newest && sameHash(newest.hash, rec.hash) && !newest.hasBlob) void ensureAvatarBlob(userId, newest);
    log.info(`Recorded avatar ${rec.hash} for ${userId} (archived)`);
    return true;
}

export function recordUserIfChanged(user?: Partial<KnownUser>, accountId?: string): Promise<void> | undefined {
    if (!user || typeof user.id !== "string") return;
    if (user.avatar === undefined) return;
    if (!shouldTrack(user.id, accountId)) return;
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
    return recordUserAvatar(user as KnownUser);
}

/** Opportunistic capture for profile/modal opens: Phoenix has no DOM sniffer,
 *  so a profile view is the closest equivalent of "the client painted this
 *  avatar". Throttled per user so the 250 ms profile refresh stays quiet. */
export function captureUserFromStore(userId: string): void {
    if (!isStoreHydrated() || !shouldTrack(userId)) return;
    const now = Date.now();
    if (now - (storeCaptureAt.get(userId) ?? 0) < STORE_CAPTURE_THROTTLE_MS) return;
    const user = resolveKnownUser(userId);
    if (!user || user.avatar === undefined) return;
    storeCaptureAt.set(userId, now);
    recordUserIfChanged(user)?.catch(e => log.warn(`Profile capture: failed to record ${userId}`, e));
}

export function resolvePollIntervalMs(): number {
    const clamp = (ms: number): number => Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, ms));
    if (settings.store.pollIntervalMode === "manual") {
        const seconds = Number(settings.store.pollIntervalSeconds);
        const safeSeconds = Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_POLL_INTERVAL_SECONDS;
        return clamp(safeSeconds * 1000);
    }
    return clamp(autoPollIntervalMs(settings.store.trackFriends, settings.store.gatewaySync));
}

async function getSweepIds(): Promise<string[]> {
    if (restUnavailable || !settings.store.pollTracked) return [];
    return sweepTargetIds(settings.store.trackFriends).filter(delayedUserIds());
}

let gapFillPromise: Promise<void> | null = null;
let gapFillToken = 0;
let gapFillAgain = false;

export function fillHistoryGaps(): Promise<void> {
    if (gapFillPromise) {
        // A trackFriends toggle can land while a pass is still walking a
        // different target set; queue another pass and let the caller await
        // the same chain instead of joining a stale one.
        gapFillAgain = true;
        return gapFillPromise;
    }
    const token = ++gapFillToken;
    const run = (async () => {
        try {
            do {
                gapFillAgain = false;
                await fillHistoryGapsNow();
            } while (gapFillAgain);
        } finally {
            if (gapFillToken === token) gapFillPromise = null;
        }
    })();
    gapFillPromise = run;
    return run;
}

async function fillHistoryGapsNow(): Promise<void> {
    const generation = getStoreGeneration();
    const ids = new Set<string>(listTrackedUsers());
    if (settings.store.trackFriends) {
        for (const id of allFriendIds()) ids.add(id);
    }
    for (const id of ids) {
        if (generation !== getStoreGeneration()) return;
        if (isKnownSelf(id)) continue;
        const user = resolveKnownUser(id);
        if (!user || user.avatar === undefined) continue;
        if (user.avatar === null) {
            setLastSeen(id);
            continue;
        }
        const newest = getHistory(id)[0];
        if (newest && sameHash(newest.hash, user.avatar)) {
            setLastSeen(id);
            continue;
        }
        try {
            await recordUserAvatar(user);
        } catch (e) {
            log.warn(`Gap fill: failed to record ${id}`, e);
        }
        if (generation !== getStoreGeneration()) return;
        if (!fetchUnavailable) await sleep(GAP_FILL_STAGGER_MS);
    }
}

export function parseRecentList(body: unknown): RecentEntry[] {
    const out: RecentEntry[] = [];
    const hashes = new Set<string>();
    const add = (hash: string, avatarId?: string): void => {
        if (hashes.has(hash)) return;
        hashes.add(hash);
        out.push({ avatarId, hash });
    };

    const list: unknown[] | null = Array.isArray(body)
        ? body
        : body && typeof body === "object" && Array.isArray((body as { avatars?: unknown }).avatars)
            ? (body as { avatars: unknown[] }).avatars
            : null;

    if (list) {
        for (const entry of list) {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
            const obj = entry as Record<string, unknown>;
            const sh = obj.storage_hash;
            if (typeof sh === "string" && HASH_RE.test(sh)) {
                add(sh, typeof obj.id === "string" && AVATAR_ID_RE.test(obj.id) ? obj.id : undefined);
            }
        }
        return out;
    }

    const walk = (v: unknown): void => {
        if (!v || typeof v !== "object") return;
        if (Array.isArray(v)) {
            for (const item of v) walk(item);
            return;
        }
        const obj = v as Record<string, unknown>;
        const sh = obj.storage_hash;
        if (typeof sh === "string" && HASH_RE.test(sh)) {
            add(sh, typeof obj.id === "string" && AVATAR_ID_RE.test(obj.id) ? obj.id : undefined);
        }
        for (const child of Object.values(obj)) walk(child);
    };
    walk(body);
    return out;
}

let recentPull: Promise<number> | null = null;

export function pullRecentFromServer(): Promise<number> {
    if (recentPull) return recentPull;
    const pull = pullRecentFromServerNow().finally(() => {
        if (recentPull === pull) recentPull = null;
    });
    recentPull = pull;
    return pull;
}

async function pullRecentFromServerNow(): Promise<number> {
    const generation = getStoreGeneration();
    const userId = UserStore.getCurrentUser()?.id;
    if (!userId || !settings.store.trackSelf || restUnavailable) return 0;
    let data: any;
    try {
        data = await RestAPI.get({ url: "/users/@me/avatars" });
    } catch (e) {
        if (generation !== getStoreGeneration()) return 0;
        if (isPlatformUnavailableError(e)) {
            noteRestUnavailable();
            return 0;
        }
        log.warn("Failed to pull recent avatars", e);
        return 0;
    }
    if (generation !== getStoreGeneration() || !isStoreHydrated()) return 0;
    const recents = parseRecentList(data?.body ?? data);
    const recs = getHistory(userId);
    const live = UserStore.getCurrentUser();
    const liveHash = typeof live?.avatar === "string" ? live.avatar.toLowerCase() : null;
    // The endpoint returns the current avatar first and older ones after it,
    // but carries no dates. Anchor the timestamps at the current avatar's
    // record (or a fresh "now" when it is not in history yet) and let each
    // older archive entry step strictly below it, so the current avatar stays
    // first instead of the last-probed archive entry landing on top.
    const currentHash = recents[0]?.hash;
    const currentRecord = currentHash
        ? recs.find(r => sameHash(r.hash, currentHash))
            ?? (liveHash ? recs.find(r => sameHash(r.hash, liveHash)) : undefined)
        : undefined;
    const anchor = currentRecord?.timestamp ?? Math.max(Date.now(), (recs[0]?.timestamp ?? 0) + 1);
    let added = 0;
    for (let i = 0; i < recents.length; i++) {
        const { hash, avatarId } = recents[i];
        if (i === 0 && liveHash && hash.toLowerCase() !== liveHash && recs.some(r => sameHash(r.hash, liveHash))) continue;
        if (await recordAvatarHash(userId, hash, avatarId, anchor - i)) added++;
        if (generation !== getStoreGeneration() || !isStoreHydrated()) return added;
    }
    return added;
}

export async function syncRecentNow(): Promise<number> {
    if (!settings.store.trackSelf) {
        showToast?.("Self tracking is disabled", "info");
        return 0;
    }
    if (!isStoreHydrated()) {
        showToast?.("Avatar history is still loading", "info");
        return 0;
    }
    const userId = UserStore.getCurrentUser()?.id;
    if (!userId) {
        showToast?.("Current user is not available yet", "info");
        return 0;
    }
    const beforeHashes = new Set(getHistory(userId).map(r => r.hash.toLowerCase()));
    const self = resolveKnownUser(userId);
    if (self?.avatar) {
        try {
            await recordUserAvatar(self);
        } catch (e) {
            log.warn("Sync recent: failed to record current avatar", e);
        }
    }
    let triedRest = false;
    if (!restUnavailable) {
        triedRest = true;
        await pullRecentFromServer();
    }
    const added = getHistory(userId).filter(r => !beforeHashes.has(r.hash.toLowerCase())).length;
    const removed = await purgeInvalidRecords(userId, rec => forgetAvatarEvidence(userId, rec.hash));
    const parts = [
        added > 0 ? `${added} new avatar(s)` : "",
        removed > 0 ? `${removed} invalid(s) removed` : ""
    ].filter(Boolean);
    const restNote = triedRest && restUnavailable ? " (Discord API is unavailable on this platform)" : "";
    showToast?.(
        `AvatarHistory: ${parts.length ? parts.join(", ") : "nothing new"}${restNote}`,
        added > 0 ? "success" : "info"
    );
    return added;
}

export async function resetAndResync(): Promise<void> {
    const requestedGeneration = getStoreGeneration();
    await resetAllHistory();
    const generation = getStoreGeneration();
    if (generation !== requestedGeneration + 1) return;
    avatarAttempts.clear();
    userRetryAfter.clear();
    userFailureCount.clear();
    storeCaptureAt.clear();
    recentPull = null;
    gapFillPromise = null;
    gapFillAgain = false;
    gapFillToken++;
    showToast?.("AvatarHistory: history cleared", "success");
    if (!settings.store.trackSelf) return;
    // Record the live avatar first so the archived pull can skip its twin.
    const selfId = UserStore.getCurrentUser()?.id;
    const self = resolveKnownUser(selfId ?? "");
    if (self?.avatar) {
        try {
            await recordUserAvatar(self);
        } catch (e) {
            log.warn("Post-reset: failed to record own avatar", e);
        }
    }
    let restored = 0;
    if (!restUnavailable) {
        restored = await pullRecentFromServer();
        if (generation !== getStoreGeneration()) return;
    }
    if (selfId) {
        void purgeInvalidRecords(selfId, rec => forgetAvatarEvidence(selfId, rec.hash))
            .catch(e => log.warn("Post-reset purge failed", e));
    }
    if (restored > 0) showToast?.(`AvatarHistory: ${restored} recent avatar(s) restored`, "success");
}

function onRateLimited(payload: { body?: { retry_after?: number }; } | Error & { body?: { retry_after?: number }; }): true {
    const requested = Number((payload as { body?: { retry_after?: number } } | undefined)?.body?.retry_after);
    const waitSeconds = Number.isFinite(requested) && requested > 0
        ? Math.min(requested, 15 * 60)
        : 5;
    backgroundSync?.pause(waitSeconds * 1000);
    return true;
}

/** Re-checks one user against the API. Returns true to abort the batch. */
export async function checkUserOnServer(userId: string): Promise<boolean> {
    if (restUnavailable || !shouldTrack(userId)) return false;
    const generation = getStoreGeneration();
    let res: any;
    try {
        res = await RestAPI.get({ url: `/users/${userId}` });
    } catch (e) {
        if (generation !== getStoreGeneration()) return false;
        if (isPlatformUnavailableError(e)) {
            noteRestUnavailable();
            return true;
        }
        const err = e as { status?: number; body?: { retry_after?: number }; } | undefined;
        if (err?.status === 429) return onRateLimited(err as { body?: { retry_after?: number }; });
        noteUserCheckFailed(userId);
        throw e;
    }
    if (generation !== getStoreGeneration()) return false;
    if (res?.status === 429) return onRateLimited(res);
    const user = res?.body ?? res;
    if (!user || user.id !== userId || user.avatar === undefined) {
        noteUserCheckFailed(userId);
        return false;
    }
    if (user.avatar === null) {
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
    try {
        await recordUserIfChanged(user);
    } catch (e) {
        noteUserCheckFailed(userId);
        throw e;
    }
    noteUserCheckOk(userId);
    return false;
}

/** Removes records whose CDN URL definitively stops resolving. */
export async function purgeInvalidRecords(
    userId: string,
    onRemoved?: (rec: AvatarRecord) => void
): Promise<number> {
    const generation = getStoreGeneration();
    let removed = 0;
    let paced = false;
    for (const rec of [...getHistory(userId)]) {
        if (generation !== getStoreGeneration()) break;
        if (rec.hasBlob) continue;
        if (paced && !fetchUnavailable) await sleep(GAP_FILL_STAGGER_MS);
        if (generation !== getStoreGeneration()) break;
        paced = true;
        const probe = await probeCdnAvatar(userId, rec.hash, avatarFormatsFor(rec.format), rec.avatarId);
        if (generation !== getStoreGeneration()) break;
        if (probe !== false) continue;
        if (await removeRecord(userId, rec)) {
            removed++;
            onRemoved?.(rec);
            log.info(`Removed invalid avatar ${rec.hash} for ${userId}`);
        }
    }
    if (removed) log.info(`Purged ${removed} invalid avatar record(s) for ${userId}`);
    return removed;
}

/** "Remember current avatar": reads from stores, then REST if the user is not
 *  cached yet. Returns false when the user has the default avatar. */
export async function rememberCurrentAvatar(userId: string): Promise<boolean> {
    if (!isStoreHydrated()) throw new Error("Avatar history store is not loaded");
    let user = resolveKnownUser(userId);
    if (!user || user.avatar === undefined) {
        if (!restUnavailable) {
            try {
                const res: any = await RestAPI.get({ url: `/users/${userId}` });
                const body = res?.body ?? res;
                if (body && typeof body.id === "string" && body.avatar !== undefined) user = body as KnownUser;
            } catch (e) {
                if (isPlatformUnavailableError(e)) noteRestUnavailable();
                else log.warn(`Remember avatar: failed to fetch ${userId}`, e);
            }
        }
    }
    if (!user || user.avatar === undefined) throw new Error("User data is not cached yet");
    if (user.avatar === null) {
        setLastSeen(userId);
        return false;
    }
    if (typeof user.avatar !== "string") return false;
    await recordUserAvatar(user);
    return true;
}

export async function rememberUserAvatar(userId: string): Promise<void> {
    await rememberCurrentAvatar(userId);
}

export function startBackgroundSync(ready: Promise<boolean>): void {
    if (backgroundSync) return;
    userRetryAfter.clear();
    userFailureCount.clear();
    backgroundSync = new BackgroundSync(
        ready,
        getSweepIds,
        checkUserOnServer,
        resolvePollIntervalMs
    );
    setPollSettingsListener(() => backgroundSync?.reschedule());
    setTrackSelfListener(on => {
        const self = UserStore.getCurrentUser();
        if (!self) return;
        if (on) {
            if (self.avatar && isStoreHydrated()) {
                void recordUserAvatar(self as KnownUser).catch(e =>
                    log.warn("Enabling trackSelf: failed to record own avatar", e));
            }
        } else {
            void setTracked(self.id, false).catch(e =>
                log.warn("Disabling trackSelf: failed to clean tracked set", e));
        }
    });
    setTrackFriendsListener(on => {
        if (!on || !isStoreHydrated()) return;
        void fillHistoryGaps().catch(e => log.warn("Enabling trackFriends: gap fill failed", e));
    });
    backgroundSync.start();
}

export function stopBackgroundSync(): void {
    setPollSettingsListener(null);
    setTrackSelfListener(null);
    setTrackFriendsListener(null);
    backgroundSync?.stop();
    backgroundSync = null;
}

