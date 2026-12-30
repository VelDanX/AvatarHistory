/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { SettingsStore } from "@api/Settings";
import { log } from "@utils/Logger";

import { avatarFormatsFor, buildAvatarUrlFallbacks } from "../cdnUrl";
import {
    BLOB_BUDGET_BYTES,
    BLOB_FETCH_SIZES,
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
import { bytesToBase64, fetchImageBytes, parseImageDimensions } from "../sync/image";
import { history, isStoreHydrated, updateRecord } from "./history";
import type { AvatarFormat, AvatarRecord } from "./types";

const OWNER = "AvatarHistory";
const ASSET_PREFIX = `equicord/avatars/${OWNER}/`;

interface HostBlobs {
    read(key: string): string | null;
    write(key: string, base64: string): boolean;
    remove(key: string): boolean;
    exists(key: string): boolean;
    stat?(key: string): number;
}

function hostBlobs(): HostBlobs | undefined {
    return (globalThis as any).equicord?.blobs as HostBlobs | undefined;
}

export function blobKeyFor(userId: string, hash: string, format: AvatarFormat): string {
    return `${userId}/${hash.toLowerCase()}.${format}`;
}

/** Virtual asset path served by the Equicord-2 artwork hook. */
export function blobAssetPath(userId: string, rec: AvatarRecord): string {
    return `${ASSET_PREFIX}${blobKeyFor(userId, rec.hash, rec.format)}`;
}

/** Virtual asset path for a temporary local file written through host blobs. */
export function localBlobAssetPath(key: string): string {
    return `${ASSET_PREFIX}${key}`;
}

/** Writes raw bytes to plugin blob storage under a local key. */
export function writeLocalBlob(key: string, bytes: Uint8Array): boolean {
    const host = hostBlobs();
    if (!host || !bytes.length) return false;
    return host.write(key, bytesToBase64(bytes));
}

export function removeLocalBlob(key: string): void {
    hostBlobs()?.remove(key);
}

export function hasLocalBlob(userId: string, rec: AvatarRecord): boolean {
    if (!rec.hasBlob) return false;
    const host = hostBlobs();
    if (!host) return false;
    return host.exists(blobKeyFor(userId, rec.hash, rec.format));
}

// Bounded LRU of decoded local copies kept as in-memory data URLs. Phoenix's
// QuickJS runtime has no createObjectURL, so this cache is what actually keeps
// recently used avatar bytes hot for Set avatar/export without re-reading disk.
const blobDataUrlCache = new Map<string, string>();

function trimBlobDataUrlCache(): void {
    const limit = Math.max(1, objectUrlCacheLimit());
    while (blobDataUrlCache.size > limit) {
        const oldest = blobDataUrlCache.keys().next().value;
        if (oldest === undefined) break;
        blobDataUrlCache.delete(oldest);
    }
}

/** Marks a local blob as recently used (keeps its cached data URL hot). */
export function touchBlobPath(userId: string, rec: AvatarRecord): void {
    const key = blobKeyFor(userId, rec.hash, rec.format);
    const cached = blobDataUrlCache.get(key);
    if (cached === undefined) return;
    blobDataUrlCache.delete(key);
    blobDataUrlCache.set(key, cached);
}

export function cachedObjectPathCount(): number {
    return blobDataUrlCache.size;
}

export function readBlobDataUrl(userId: string, rec: AvatarRecord): string | null {
    const key = blobKeyFor(userId, rec.hash, rec.format);
    const cached = blobDataUrlCache.get(key);
    if (cached !== undefined) {
        blobDataUrlCache.delete(key);
        blobDataUrlCache.set(key, cached);
        return cached;
    }
    const host = hostBlobs();
    if (!host) return null;
    const data = host.read(key);
    if (!data) return null;
    const url = `data:image/${rec.format};base64,${data}`;
    blobDataUrlCache.set(key, url);
    trimBlobDataUrlCache();
    return url;
}

export function cachedBlobBytes(): number {
    let total = 0;
    for (const entry of Object.values(history)) {
        for (const rec of entry.records) if (rec.hasBlob && rec.size > 0) total += rec.size;
    }
    return total;
}

export function cachedBlobCount(): number {
    let total = 0;
    for (const entry of Object.values(history)) {
        for (const rec of entry.records) if (rec.hasBlob) total++;
    }
    return total;
}

function configuredNumber(name: string, fallback: number, min: number, max: number): number {
    const plugin = (SettingsStore as any).plain?.plugins?.AvatarHistory as Record<string, unknown> | undefined;
    const parsed = Number(plugin?.[name]);
    return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

export function cacheBudgetBytes(): number {
    return configuredNumber(
        "cacheBudgetMegabytes",
        DEFAULT_BLOB_CACHE_BUDGET_MB,
        MIN_BLOB_CACHE_BUDGET_MB,
        MAX_BLOB_CACHE_BUDGET_MB
    ) * 1024 * 1024;
}

export function blobDownloadConcurrency(): number {
    return Math.floor(configuredNumber(
        "downloadConcurrency",
        DEFAULT_BLOB_DOWNLOAD_CONCURRENCY,
        MIN_BLOB_DOWNLOAD_CONCURRENCY,
        MAX_BLOB_DOWNLOAD_CONCURRENCY
    ));
}

export function objectUrlCacheLimit(): number {
    return Math.floor(configuredNumber(
        "objectUrlCacheLimit",
        DEFAULT_OBJECT_URL_CACHE_LIMIT,
        MIN_OBJECT_URL_CACHE_LIMIT,
        MAX_OBJECT_URL_CACHE_LIMIT
    ));
}

let activeDownloads = 0;
const downloadWaiters: Array<() => void> = [];

async function acquireDownloadSlot(): Promise<void> {
    if (activeDownloads < blobDownloadConcurrency()) {
        activeDownloads++;
        return;
    }
    await new Promise<void>(resolve => downloadWaiters.push(resolve));
}

function releaseDownloadSlot(): void {
    activeDownloads--;
    while (downloadWaiters.length && activeDownloads < blobDownloadConcurrency()) {
        activeDownloads++;
        downloadWaiters.shift()!();
    }
}

const FAILED_RETRY_MS = 30_000;
const FAILED_LIMIT = 500;
const failedKeys = new Map<string, number>();
const pendingBlobs = new Map<string, Promise<boolean>>();
const revokedFetches = new Set<string>();

function recordKey(userId: string, hash: string): string {
    return `${userId}:${hash.toLowerCase()}`;
}

function markFailed(key: string): void {
    failedKeys.set(key, Date.now());
    while (failedKeys.size > FAILED_LIMIT) {
        const oldest = failedKeys.keys().next().value;
        if (oldest === undefined) break;
        failedKeys.delete(oldest);
    }
}

export function isImageUnavailable(userId: string, rec: AvatarRecord): boolean {
    const at = failedKeys.get(recordKey(userId, rec.hash));
    return !hasLocalBlob(userId, rec) && at != null && Date.now() - at < FAILED_RETRY_MS;
}

function redrawUi(): void {
    try {
        (globalThis as any).equicord?.ui?.redraw?.();
    } catch { }
}

/** Writes bytes for a record and marks it as locally cached. */
export function cacheBlobBytes(
    userId: string,
    rec: AvatarRecord,
    bytes: Uint8Array,
    format: AvatarFormat = rec.format
): boolean {
    const host = hostBlobs();
    if (!host || !isStoreHydrated()) return false;
    if (!bytes.length || bytes.length > BLOB_BUDGET_BYTES) return false;
    const alreadyCounted = rec.hasBlob ? rec.size : 0;
    if (cachedBlobBytes() - alreadyCounted + bytes.length > cacheBudgetBytes()) return false;
    const key = blobKeyFor(userId, rec.hash, format);
    const encoded = bytesToBase64(bytes);
    if (!host.write(key, encoded)) return false;
    failedKeys.delete(recordKey(userId, rec.hash));
    updateRecord(userId, rec, {
        hasBlob: true,
        size: bytes.length,
        ...(format !== rec.format ? { format } : {})
    });
    return true;
}

/** Copies a local copy onto a new hash/format after the same-image dedupe
 * rewrites a record's identity. */
export function migrateBlobAfterHashChange(
    userId: string,
    oldRec: AvatarRecord,
    newHash: string,
    newFormat: AvatarFormat
): boolean {
    const host = hostBlobs();
    if (!host || !oldRec.hasBlob) return true;
    const oldKey = blobKeyFor(userId, oldRec.hash, oldRec.format);
    const newKey = blobKeyFor(userId, newHash, newFormat);
    if (oldKey === newKey) return true;
    const data = host.read(oldKey);
    if (data && host.write(newKey, data)) {
        host.remove(oldKey);
        return true;
    }
    return false;
}

export function removeBlobForRecord(userId: string, rec: AvatarRecord): void {
    const host = hostBlobs();
    const pendingKey = recordKey(userId, rec.hash);
    failedKeys.delete(pendingKey);
    if (pendingBlobs.has(pendingKey)) revokedFetches.add(pendingKey);
    if (!host) return;
    for (const format of new Set<AvatarFormat>([rec.format, "png", "gif", "webp"])) {
        const key = blobKeyFor(userId, rec.hash, format);
        blobDataUrlCache.delete(key);
        host.remove(key);
    }
}

/** Downloads and caches the best CDN copy for a record that has no local copy.
 * Returns true when a local blob is available afterwards. */
export function ensureAvatarBlob(userId: string, rec: AvatarRecord): Promise<boolean> {
    if (!isStoreHydrated() || !hostBlobs()) return Promise.resolve(false);
    const host = hostBlobs()!;
    const existingKey = blobKeyFor(userId, rec.hash, rec.format);
    if (rec.hasBlob && host.exists(existingKey)) {
        return Promise.resolve(true);
    }
    const key = recordKey(userId, rec.hash);
    const inflight = pendingBlobs.get(key);
    if (inflight) return inflight;
    const promise = (async () => {
        // Another path may have written the copy while the record was stale.
        const statSize = host.stat?.(existingKey) ?? 0;
        if (statSize > 0) {
            updateRecord(userId, rec, { hasBlob: true, size: statSize });
            return true;
        }
        const formats = avatarFormatsFor(rec.format);
        let found: { format: AvatarFormat; bytes: Uint8Array; width: number; height: number; } | null = null;
        outer: for (const [formatIndex, format] of formats.entries()) {
            const sizes = formatIndex === 0 ? BLOB_FETCH_SIZES : [BLOB_FETCH_SIZES[0]];
            const urls = buildAvatarUrlFallbacks(userId, rec.hash, format, rec.avatarId, sizes);
            for (const url of urls) {
                if (revokedFetches.has(key)) return false;
                await acquireDownloadSlot();
                let bytes: Uint8Array | null = null;
                try {
                    bytes = await fetchImageBytes(url);
                } finally {
                    releaseDownloadSlot();
                }
                if (!bytes) continue;
                const dims = parseImageDimensions(bytes, format);
                if (!dims) continue;
                found = { format, bytes, width: dims.width, height: dims.height };
                break outer;
            }
        }
        if (!found || revokedFetches.has(key)) {
            if (!revokedFetches.has(key)) {
                markFailed(key);
                if (rec.hasBlob) updateRecord(userId, rec, { hasBlob: false });
                redrawUi();
            }
            return false;
        }
        const patch: Partial<AvatarRecord> = {
            format: found.format,
            size: found.bytes.length,
            width: found.width,
            height: found.height
        };
        if (found.bytes.length <= BLOB_BUDGET_BYTES
            && cachedBlobBytes() - (rec.hasBlob ? rec.size : 0) + found.bytes.length <= cacheBudgetBytes()) {
            const targetKey = blobKeyFor(userId, rec.hash, found.format);
            if (host.write(targetKey, bytesToBase64(found.bytes))) {
                if (revokedFetches.has(key)) {
                    host.remove(targetKey);
                    return false;
                }
                failedKeys.delete(key);
                updateRecord(userId, rec, { ...patch, hasBlob: true });
                redrawUi();
                return true;
            }
        }
        updateRecord(userId, rec, { ...patch, hasBlob: false });
        // CDN image exists; it simply did not fit the cache budget or could
        // not be written. Keep falling back to the CDN URL instead of showing
        // the "invalid image" placeholder.
        failedKeys.delete(key);
        redrawUi();
        return false;
    })().catch(e => {
        log.warn("Avatar blob download failed", userId, rec.hash, e);
        markFailed(key);
        redrawUi();
        return false;
    }).finally(() => {
        revokedFetches.delete(key);
        pendingBlobs.delete(key);
    });
    pendingBlobs.set(key, promise);
    return promise;
}

