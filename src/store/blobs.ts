/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { del, get, set } from "@api/DataStore";
import { SettingsStore } from "@api/Settings";
import { Logger } from "@utils/Logger";

import { avatarFormatsFor, buildAvatarUrlFallbacks } from "../cdnUrl";
import {
    BLOB_BUDGET_BYTES,
    BLOB_FETCH_SIZES,
    BLOB_FETCH_TIMEOUT_MS,
    DEFAULT_BLOB_CACHE_BUDGET_MB,
    DEFAULT_BLOB_DOWNLOAD_CONCURRENCY,
    DEFAULT_OBJECT_URL_CACHE_LIMIT,
    MAX_BLOB_CACHE_BUDGET_MB,
    MAX_BLOB_DOWNLOAD_CONCURRENCY,
    MAX_OBJECT_URL_CACHE_LIMIT,
    MIN_BLOB_CACHE_BUDGET_MB,
    MIN_BLOB_DOWNLOAD_CONCURRENCY,
    MIN_OBJECT_URL_CACHE_LIMIT
} from "../config";
import { markOwnRequest } from "../sync/ownRequests";
// Intentional cycle with ./history: runtime-only use of hoisted declarations, safe under ESM.
import { getHistoryRevision, history, isStoreHydrated, updateRecord } from "./history";
import { AvatarRecord, blobKeyFor } from "./types";

const log = new Logger("AvatarHistory");

const pendingBlobs = new Map<string, Promise<Blob | null>>();
interface CachedObjectUrl {
    url: string;
    refs: number;
    lastUsed: number;
}
const blobObjectUrls = new Map<string, CachedObjectUrl>();
const pendingBlobObjectUrls = new Map<string, Promise<string | null>>();
/** Object URL bookkeeping is keyed case-insensitively, like record hashes. */
const objectUrlKey = (userId: string, rec: AvatarRecord): string => `${userId}:${rec.hash.toLowerCase()}`;

const revokedBlobFetches = new Set<string>();
const revokedBlobObjectUrls = new Set<string>();

function configuredNumber(value: unknown, fallback: number, min: number, max: number): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

/** Read through the unproxied store on purpose: importing the plugin settings
 *  module here would create a settings → UI → store → blobs cycle. The defaults
 *  below cover a value that has never been written. */
function configuredSetting(name: string, fallback: number, min: number, max: number): number {
    const plugin = SettingsStore.plain.plugins.AvatarHistory as Record<string, unknown> | undefined;
    return configuredNumber(plugin?.[name], fallback, min, max);
}

function cacheBudgetBytes(): number {
    return configuredSetting(
        "cacheBudgetMegabytes",
        DEFAULT_BLOB_CACHE_BUDGET_MB,
        MIN_BLOB_CACHE_BUDGET_MB,
        MAX_BLOB_CACHE_BUDGET_MB
    ) * 1024 * 1024;
}

function downloadConcurrency(): number {
    return Math.floor(configuredSetting(
        "downloadConcurrency",
        DEFAULT_BLOB_DOWNLOAD_CONCURRENCY,
        MIN_BLOB_DOWNLOAD_CONCURRENCY,
        MAX_BLOB_DOWNLOAD_CONCURRENCY
    ));
}

function objectUrlCacheLimit(): number {
    return Math.floor(configuredSetting(
        "objectUrlCacheLimit",
        DEFAULT_OBJECT_URL_CACHE_LIMIT,
        MIN_OBJECT_URL_CACHE_LIMIT,
        MAX_OBJECT_URL_CACHE_LIMIT
    ));
}

/** Bytes currently accounted for by cached copies. Metadata `size` is written
 *  whenever a blob is stored or read back, so this stays cheap and avoids
 *  reading every multi-MB blob just to show or enforce the budget. Memoized on
 *  the history revision: the cache write path calls this per stored blob, and
 *  recomputing the whole history on every write was O(n²) for a cold cache. */
let cachedStatsRevision = -1;
let cachedBytesValue = 0;
let cachedCountValue = 0;
function refreshBlobStats(revision: number): void {
    if (revision === cachedStatsRevision) return;
    let bytes = 0;
    let count = 0;
    for (const entry of Object.values(history)) {
        for (const rec of entry.records) {
            if (!rec.hasBlob) continue;
            count++;
            if (rec.size > 0) bytes += rec.size;
        }
    }
    cachedStatsRevision = revision;
    cachedBytesValue = bytes;
    cachedCountValue = count;
}
export function cachedBlobBytes(): number {
    refreshBlobStats(getHistoryRevision());
    return cachedBytesValue;
}
export function cachedBlobCount(): number {
    refreshBlobStats(getHistoryRevision());
    return cachedCountValue;
}

// A tiny FIFO semaphore: rail/profile opens can request dozens of copies at
// once, but the network should only serve the configured number concurrently.
// Interactive actions (right-click download, copy image, set avatar) jump to
// the front so they do not queue behind background repairs/probes.
let activeDownloads = 0;
const downloadWaiters: Array<{ resolve: () => void; priority: boolean; }> = [];

async function acquireDownloadSlot(priority = false): Promise<void> {
    if (activeDownloads < downloadConcurrency()) {
        activeDownloads++;
        return;
    }
    await new Promise<void>(resolve => {
        if (priority) {
            const firstNormal = downloadWaiters.findIndex(w => !w.priority);
            const waiter = { resolve, priority: true };
            if (firstNormal === -1) downloadWaiters.push(waiter);
            else downloadWaiters.splice(firstNormal, 0, waiter);
        } else {
            downloadWaiters.push({ resolve, priority: false });
        }
    });
}

function releaseDownloadSlot(): void {
    activeDownloads--;
    while (downloadWaiters.length && activeDownloads < downloadConcurrency()) {
        activeDownloads++;
        const next = downloadWaiters.shift()!;
        next.resolve();
    }
}

/** One bounded CDN request. The concurrency slot covers the body transfer too,
 *  not just the headers, and a timeout releases it even if the CDN hangs. */
async function fetchBlobCandidate(url: string, priority = false): Promise<Blob | null> {
    await acquireDownloadSlot(priority);
    const control = new AbortController();
    const timer = setTimeout(() => control.abort(), BLOB_FETCH_TIMEOUT_MS);
    try {
        markOwnRequest(url);
        const res = await fetch(url, { credentials: "omit", signal: control.signal });
        if (!res.ok) return null;
        return await res.blob();
    } finally {
        clearTimeout(timer);
        releaseDownloadSlot();
    }
}

// Serialize the budget check and the write: two concurrent downloads must not
// both observe the same remaining space and overshoot the configured total.
let blobWriteChain: Promise<void> = Promise.resolve();

export function cacheBlobWithinBudget(
    userId: string,
    rec: AvatarRecord,
    key: string,
    blob: Blob
): Promise<boolean> {
    const write = blobWriteChain.then(async () => {
        if (revokedBlobFetches.has(key)) return false;
        if (!isStoreHydrated()) return false;
        const alreadyCounted = rec.hasBlob ? rec.size : 0;
        const used = cachedBlobBytes() - alreadyCounted;
        const budget = cacheBudgetBytes();
        if (used + blob.size > budget) {
            log.debug(
                `Not caching avatar blob: cache budget reached (${used + blob.size} > ${budget})`,
                userId, rec.hash
            );
            return false;
        }
        await set(key, blob);
        failedBlobFetches.delete(key);
        // A deletion may have started while the write was in flight; its
        // tombstone was already set, so remove the copy we just resurrected.
        if (revokedBlobFetches.has(key)) {
            await del(key).catch(e => log.debug("Removing orphan avatar blob failed", userId, rec.hash, e));
            return false;
        }
        updateRecord(userId, rec, { hasBlob: true, size: blob.size });
        return true;
    }).catch(e => {
        log.debug("Persisting avatar blob failed", userId, rec.hash, e);
        return false;
    });
    blobWriteChain = write.then(() => { });
    return write;
}

/** Marks a deleted copy. A slower read or fetch must not put it back after
 *  its history record is gone. The tombstone is released when that fetch ends,
 *  so a later, intentional recording of the same hash can cache it again. */
export function cancelBlobFetches(userId: string, recs: AvatarRecord[]): void {
    for (const rec of recs) {
        const key = blobKeyFor(userId, rec.hash);
        if (pendingBlobs.has(key)) revokedBlobFetches.add(key);
        failedBlobFetches.delete(key);
    }
}

/** Moves a cached copy when a same-image hash replacement rewrites a record's
 *  hash; the blob key includes the hash, so leaving the old key behind would
 *  orphan the copy and make the new record re-download or lose it. */
export function migrateBlobHash(userId: string, oldHash: string, newHash: string): Promise<boolean> {
    const oldKey = blobKeyFor(userId, oldHash);
    const newKey = blobKeyFor(userId, newHash);
    if (oldKey === newKey) return Promise.resolve(true);
    const write = blobWriteChain.then(async () => {
        if (revokedBlobFetches.has(newKey)) return false;
        try {
            const blob = await get<Blob>(oldKey);
            if (!blob) return false;
            await set(newKey, blob);
            if (revokedBlobFetches.has(newKey)) {
                await del(newKey).catch(e => log.debug("Removing migrated avatar blob failed", userId, newHash, e));
                return false;
            }
            await del(oldKey).catch(e => log.debug("Removing old avatar blob key failed", userId, oldHash, e));
            return true;
        } catch (e) {
            log.debug("Migrating avatar blob key failed", userId, oldHash, e);
            return false;
        }
    });
    blobWriteChain = write.then(() => { });
    return write;
}

/** Reads the local copy as bytes for same-image comparison without a network
 *  request. */
export async function readAvatarBlobBytes(userId: string, rec: AvatarRecord): Promise<Uint8Array | null> {
    if (!rec.hasBlob) return null;
    try {
        const blob = await get<Blob>(blobKeyFor(userId, rec.hash));
        if (!blob) return null;
        return new Uint8Array(await blob.arrayBuffer());
    } catch {
        return null;
    }
}

/** A missing/dead avatar is retried on every profile/lightbox mount unless its
 *  failure is remembered for a while; each retry walks up to 18 CDN URLs. */
const BLOB_FAILURE_TTL_MS = 2 * 60_000;
const BLOB_FAILURE_LIMIT = 500;
const failedBlobFetches = new Map<string, number>();

function noteBlobFailure(key: string): void {
    failedBlobFetches.set(key, Date.now());
    while (failedBlobFetches.size > BLOB_FAILURE_LIMIT) {
        const oldest = failedBlobFetches.keys().next().value;
        if (oldest == null) break;
        failedBlobFetches.delete(oldest);
    }
}

export async function fetchAvatarBlob(userId: string, rec: AvatarRecord, priority = false): Promise<Blob | null> {
    if (!isStoreHydrated()) return null;
    const key = blobKeyFor(userId, rec.hash);
    // The in-flight copy belongs to a record that was just deleted. Wait for
    // its tombstone to clear, then make a fresh request instead of handing
    // this caller the doomed promise (a new observation of the same hash must
    // be able to cache its own copy). Iterative and bounded: a burst of
    // deletions must not turn into unbounded recursion.
    for (let attempt = 0; attempt < 4; attempt++) {
        const inflight = pendingBlobs.get(key);
        if (inflight) {
            if (!revokedBlobFetches.has(key)) return inflight;
            await inflight;
            continue;
        }
        revokedBlobFetches.delete(key);

        const promise = (async () => {
            try {
                const cached = await get<Blob>(key);
                if (cached) {
                    if (revokedBlobFetches.has(key)) return null;
                    // A blob read back out of the store is a real persisted copy.
                    failedBlobFetches.delete(key);
                    measureIfNeeded(userId, rec, cached);
                    updateRecord(userId, rec, { hasBlob: true, size: cached.size });
                    return cached;
                }
                const failedAt = failedBlobFetches.get(key);
                if (failedAt != null) {
                    if (Date.now() - failedAt < BLOB_FAILURE_TTL_MS) return null;
                    failedBlobFetches.delete(key);
                }
                // Best quality first, per path: the archived path is the only one
                // that exists for hashes that are no longer the user's current
                // avatar, and a stored copy outlives the CDN entry entirely. The
                // preferred format goes first, but records captured before the CDN
                // verdict was stored may only exist as another one.
                const formats = avatarFormatsFor(rec.format);
                let blob: Blob | null = null;
                let foundFormat = rec.format;
                for (const [formatIndex, format] of formats.entries()) {
                    if (revokedBlobFetches.has(key)) return null;
                    // The preferred format walks every path and size. A fallback
                    // format only needs the best candidate: it exists to repair a
                    // record whose stored format was wrong, not to triple the
                    // worst-case walk (and keep this key pending for minutes).
                    const sizes = formatIndex === 0 ? BLOB_FETCH_SIZES : [BLOB_FETCH_SIZES[0]];
                    const urls = buildAvatarUrlFallbacks(userId, rec.hash, format, rec.avatarId, sizes);
                    for (const url of urls) {
                        if (revokedBlobFetches.has(key)) return null;
                        // Bounded and globally paced: a request that never settles
                        // would pin its key in `pendingBlobs` for the session, and
                        // dedup would hand that dead promise to every later caller.
                        try {
                            blob = await fetchBlobCandidate(url, priority);
                            if (blob) {
                                foundFormat = format;
                                break;
                            }
                        } catch (e) {
                            // Timeout / abort / network failure: try the next URL shape.
                            log.debug("fetchAvatarBlob fetch failed", userId, rec.hash, url, e);
                        }
                    }
                    if (blob) break;
                }
                if (!blob || revokedBlobFetches.has(key)) {
                    if (!blob) noteBlobFailure(key);
                    return null;
                }
                failedBlobFetches.delete(key);
                // A 200 is not proof of an image: storing an error page would become a
                // permanently broken thumbnail that never re-fetches. Only treat the
                // decoded format as trustworthy after the body passes this check.
                const bt = (blob.type ?? "").toLowerCase();
                if (bt && !bt.startsWith("image/") && bt !== "application/octet-stream") {
                    log.debug("fetchAvatarBlob got a non-image body", userId, rec.hash, bt);
                    return null;
                }
                if (foundFormat !== rec.format) updateRecord(userId, rec, { format: foundFormat });
                // Metadata is recorded even for an oversized blob; only the *persisted
                // copy* is skipped, since that is what the budget is about.
                measureIfNeeded(userId, rec, blob);
                if (blob.size > BLOB_BUDGET_BYTES) {
                    // hasBlob stays false: nothing was written under the blob key, and
                    // marking it would make purgeInvalidRecords and the sniffer's
                    // repair pass skip the record forever.
                    log.debug(`Not caching oversized avatar blob (${blob.size} > ${BLOB_BUDGET_BYTES})`, userId, rec.hash);
                    updateRecord(userId, rec, { size: blob.size });
                    return blob;
                }
                const stored = await cacheBlobWithinBudget(userId, rec, key, blob);
                if (!stored) {
                    if (revokedBlobFetches.has(key)) return null;
                    updateRecord(userId, rec, { size: blob.size });
                }
                return blob;
            } catch (e) {
                log.debug("fetchAvatarBlob failed", userId, rec.hash, e);
                return null;
            } finally {
                revokedBlobFetches.delete(key);
                pendingBlobs.delete(key);
            }
        })();

        pendingBlobs.set(key, promise);
        return promise;
    }
    return null;
}

function acquireCachedObjectUrl(key: string): string | null {
    const entry = blobObjectUrls.get(key);
    if (!entry) return null;
    entry.refs++;
    entry.lastUsed = Date.now();
    return entry.url;
}

/** Evict least-recently-used, unreferenced object URLs only: an image already
 *  mounted in the profile/lightbox keeps its lease until it unmounts. */
function trimObjectUrls(): void {
    const limit = objectUrlCacheLimit();
    let removed = false;
    while (blobObjectUrls.size > limit) {
        let victim: string | null = null;
        let oldest = Infinity;
        for (const [key, entry] of blobObjectUrls) {
            if (entry.refs === 0 && entry.lastUsed < oldest) {
                victim = key;
                oldest = entry.lastUsed;
            }
        }
        if (victim == null) break;
        const entry = blobObjectUrls.get(victim);
        if (entry) URL.revokeObjectURL(entry.url);
        blobObjectUrls.delete(victim);
        removed = true;
    }
    if (removed) notifyCacheListeners();
}

export function cachedObjectUrlCount(): number {
    return blobObjectUrls.size;
}

const cacheListeners = new Set<() => void>();
let cacheNotifyTimer: ReturnType<typeof setTimeout> | null = null;

/** A gallery opening resolves hundreds of blob object URLs in a burst; every
 *  resolution used to wake generic cache subscribers (gallery grids, storage
 *  summaries) separately, turning one open into hundreds of full re-renders.
 *  Coalesce the burst into a single notification per tick instead. */
function notifyCacheListeners(): void {
    if (cacheNotifyTimer != null) return;
    cacheNotifyTimer = setTimeout(() => {
        cacheNotifyTimer = null;
        for (const listener of [...cacheListeners]) {
            try {
                listener();
            } catch (e) {
                log.warn("Avatar history cache listener failed", e);
            }
        }
    }, 16);
}

export function subscribeBlobCache(listener: () => void): () => void {
    cacheListeners.add(listener);
    return () => {
        cacheListeners.delete(listener);
    };
}

export async function getBlobObjectUrl(userId: string, rec: AvatarRecord): Promise<string | null> {
    const key = objectUrlKey(userId, rec);
    const existing = acquireCachedObjectUrl(key);
    if (existing) return existing;
    const inflight = pendingBlobObjectUrls.get(key);
    if (inflight) {
        const url = await inflight;
        return url ? acquireCachedObjectUrl(key) : null;
    }

    const promise = (async () => {
        const blob = await fetchAvatarBlob(userId, rec);
        if (!blob || revokedBlobObjectUrls.has(key)) return null;
        const url = URL.createObjectURL(blob);
        // The caller of this promise owns the first lease. Joined callers below
        // acquire their own, so unmounting one thumbnail cannot revoke a URL
        // another one is still using.
        blobObjectUrls.set(key, { url, refs: 1, lastUsed: Date.now() });
        notifyCacheListeners();
        return url;
    })().finally(() => {
        pendingBlobObjectUrls.delete(key);
        revokedBlobObjectUrls.delete(key);
    });
    pendingBlobObjectUrls.set(key, promise);
    return promise;
}

let trimTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleTrim(): void {
    if (trimTimer != null) return;
    trimTimer = setTimeout(() => {
        trimTimer = null;
        trimObjectUrls();
    }, 0);
}

/** Releases one component's lease. The URL is not revoked here: that happens
 *  when the LRU trims an unreferenced entry, so a quick reopen is free. Trimming
 *  is deferred so another image joining the same URL in the same tick acquires
 *  its lease before the cache can drop it. */
export function releaseBlobObjectUrl(userId: string, rec: AvatarRecord): void {
    const key = objectUrlKey(userId, rec);
    const entry = blobObjectUrls.get(key);
    if (!entry) return;
    entry.refs = Math.max(0, entry.refs - 1);
    entry.lastUsed = Date.now();
    scheduleTrim();
}

export function revokeBlobObjectUrl(userId: string, rec: AvatarRecord): void {
    const key = objectUrlKey(userId, rec);
    // A late blob read must not recreate an URL after its record was removed.
    if (pendingBlobObjectUrls.has(key)) revokedBlobObjectUrls.add(key);
    const entry = blobObjectUrls.get(key);
    if (entry) {
        URL.revokeObjectURL(entry.url);
        blobObjectUrls.delete(key);
        // No notify here: every caller also changes history, and a bulk reset
        // would otherwise wake the settings UI once per record.
    }
}

export function clearBlobUrls(): void {
    if (cacheNotifyTimer != null) {
        clearTimeout(cacheNotifyTimer);
        cacheNotifyTimer = null;
    }
    for (const key of pendingBlobObjectUrls.keys()) revokedBlobObjectUrls.add(key);
    for (const entry of blobObjectUrls.values()) URL.revokeObjectURL(entry.url);
    const hadEntries = blobObjectUrls.size > 0;
    blobObjectUrls.clear();
    failedBlobFetches.clear();
    if (hadEntries) notifyCacheListeners();
}

// Starts an async decode to fill in `width`/`height` if they are still unknown,
// and patches the result through updateRecord. It deliberately mutates nothing:
// size and hasBlob travel in the caller's patch, so nothing is lost if `rec`
// goes stale during the decode.
export function measureIfNeeded(userId: string, rec: AvatarRecord, blob: Blob): void {
    if (!rec.width || !rec.height) void measureBlob(userId, rec, blob);
}

async function measureBlob(userId: string, rec: AvatarRecord, blob: Blob): Promise<void> {
    const url = URL.createObjectURL(blob);
    try {
        const img = new Image();
        // Bounded like every other remote wait in the plugin (fetchAvatarBlob,
        // probeCandidates): an Image that fires neither onload nor onerror
        // would otherwise leave this object URL un-revoked forever — the
        // revoke below sits in a finally that only runs once the promise settles.
        const state = { timer: undefined as ReturnType<typeof setTimeout> | undefined };
        await new Promise<void>(resolve => {
            const finish = (): void => {
                clearTimeout(state.timer);
                img.onload = null;
                img.onerror = null;
                resolve();
            };
            state.timer = setTimeout(finish, BLOB_FETCH_TIMEOUT_MS);
            img.onload = finish;
            img.onerror = finish;
            img.src = url;
        });
        // naturalWidth stays 0 until a real decode, so an error or the timeout
        // leaves the record's dimensions unpatched instead of writing 0, 0.
        if (img.naturalWidth) updateRecord(userId, rec, { width: img.naturalWidth, height: img.naturalHeight });
    } catch (e) {
        log.debug("measureBlob failed", userId, rec.hash, e);
    } finally {
        URL.revokeObjectURL(url);
    }
}

export function blobToDataUrl(blob: Blob, mimeType?: string): Promise<string> {
    // A response may arrive with no/foreign Content-Type (fetchAvatarBlob
    // tolerates application/octet-stream). Rebuilding the Blob with the known
    // image type gives DataReader a valid `data:image/...` header.
    const source = mimeType ? new Blob([blob], { type: mimeType }) : blob;
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(source);
    });
}

export interface AvatarCropRect {
    x: number;
    y: number;
    size: number;
}

function normalizeCrop(crop?: AvatarCropRect): AvatarCropRect | null {
    if (!crop) return null;
    const size = Math.min(1, Math.max(0.05, Number(crop.size) || 1));
    const x = Math.min(Math.max(0, Number(crop.x) || 0), 1 - size);
    const y = Math.min(Math.max(0, Number(crop.y) || 0), 1 - size);
    return { x, y, size };
}

/** Crops a user-picked local image (File) to a square PNG for /users/@me. */
export async function pickedImageToDataUrl(file: File, crop?: AvatarCropRect): Promise<string | null> {
    if (!file.type.startsWith("image/") && !/\.(png|jpe?g|webp|gif)$/i.test(file.name)) return null;
    const normalized = normalizeCrop(crop);
    if (normalized && !(normalized.x === 0 && normalized.y === 0 && normalized.size === 1)) {
        return blobToCroppedPngDataUrl(file, normalized);
    }
    const type = file.type.toLowerCase().split(";")[0].trim();
    // Discord accepts PNG, GIF and JPEG avatars. Anything else the picker or
    // the clipboard can hand us (WebP, BMP, SVG…) is converted to PNG instead
    // of being uploaded with a MIME type Discord rejects. `image/jpg` is a
    // nonstandard alias for `image/jpeg` and is normalized as well.
    if (type === "image/png" || type === "image/gif") return blobToDataUrl(file, type);
    if (type === "image/jpeg" || type === "image/jpg") return blobToDataUrl(file, "image/jpeg");
    return blobToPngDataUrl(file);
}

export async function avatarToDataUrl(userId: string, rec: AvatarRecord, crop?: AvatarCropRect, priority = false): Promise<string | null> {
    // fetchAvatarBlob already walks every path, size and format candidate; a
    // second walk here would only repeat the same dead requests.
    const blob = await fetchAvatarBlob(userId, rec, priority);
    if (!blob) return null;
    const type = (blob.type ?? "").toLowerCase().split(";")[0].trim();
    const normalized = normalizeCrop(crop);
    const full = !normalized || (normalized.x === 0 && normalized.y === 0 && normalized.size === 1);
    if (!full) {
        return blobToCroppedPngDataUrl(blob, normalized);
    }
    if (type === "image/webp" || (!type.startsWith("image/") && rec.format === "webp")) {
        return blobToPngDataUrl(blob);
    }
    if (type.startsWith("image/")) {
        return blobToDataUrl(blob);
    }
    // No trustworthy image MIME: use the record's format so Discord does not
    // receive `data:application/octet-stream` as the avatar.
    return blobToDataUrl(blob, `image/${rec.format}`);
}

function blobToCroppedPngDataUrl(blob: Blob, crop: AvatarCropRect): Promise<string | null> {
    return new Promise(resolve => {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        let settled = false;
        const timer = setTimeout(() => finish(null), BLOB_FETCH_TIMEOUT_MS);
        function finish(result: string | null): void {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            img.onload = img.onerror = null;
            URL.revokeObjectURL(url);
            resolve(result);
        }
        img.onload = () => {
            if (!img.naturalWidth || !img.naturalHeight) {
                finish(null);
                return;
            }
            // The preview frame is a square with `object-fit: cover`, so only the
            // centre square of a non-square source is visible. Map the crop square
            // through that same cover fit, or a cropped landscape/portrait image
            // would be cut from coordinates the user never saw.
            const side = Math.min(img.naturalWidth, img.naturalHeight);
            const offsetX = (img.naturalWidth - side) / 2;
            const offsetY = (img.naturalHeight - side) / 2;
            const out = Math.min(1024, Math.max(1, Math.round(side * crop.size)));
            const sx = Math.round(offsetX + side * crop.x);
            const sy = Math.round(offsetY + side * crop.y);
            const canvas = document.createElement("canvas");
            canvas.width = out;
            canvas.height = out;
            const ctx = canvas.getContext("2d");
            if (!ctx) {
                finish(null);
                return;
            }
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = "high";
            ctx.drawImage(img, sx, sy, Math.max(1, Math.round(side * crop.size)), Math.max(1, Math.round(side * crop.size)), 0, 0, out, out);
            finish(canvas.toDataURL("image/png"));
        };
        img.onerror = () => finish(null);
        img.src = url;
    });
}

function blobToPngDataUrl(blob: Blob): Promise<string | null> {
    return new Promise(resolve => {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        let settled = false;
        // Bounded like every other image wait here: a decode that never fires
        // load/error would leave the apply button spinning.
        const timer = setTimeout(() => finish(null), BLOB_FETCH_TIMEOUT_MS);
        function finish(result: string | null): void {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            img.onload = img.onerror = null;
            URL.revokeObjectURL(url);
            resolve(result);
        }
        img.onload = () => {
            if (!img.naturalWidth || !img.naturalHeight) {
                finish(null);
                return;
            }
            const canvas = document.createElement("canvas");
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
            const ctx = canvas.getContext("2d");
            if (!ctx) {
                finish(null);
                return;
            }
            ctx.drawImage(img, 0, 0);
            finish(canvas.toDataURL("image/png"));
        };
        img.onerror = () => finish(null);
        img.src = url;
    });
}
