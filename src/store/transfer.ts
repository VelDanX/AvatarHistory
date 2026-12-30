/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { delMany, get } from "@api/DataStore";
import { Logger } from "@utils/Logger";

import { BLOB_BUDGET_BYTES, IMPORT_MAX_FILE_BYTES, IMPORT_MAX_RECORDS, IMPORT_MAX_USERS, IMPORT_MIN_TIMESTAMP_MS } from "../config";
import { blobToDataUrl, cacheBlobWithinBudget, measureIfNeeded } from "./blobs";
import { getHistory, getLastSeenAt, getStoreGeneration, history, isStoreHydrated, notifyListeners, persistHistory, updateRecord } from "./history";
import { AvatarRecord, blobKeyFor, sameHash, UserHistory } from "./types";

const log = new Logger("AvatarHistory");

/** On-disk export format version. Bumped independently of HISTORY_VERSION: the
 *  file keeps the flat `Record<userId, AvatarRecord[]>` shape so older builds can
 *  read it, and carries no local bookkeeping. */
export const EXPORT_VERSION = 1;

export async function exportHistory(onProgress?: (done: number, total: number) => void): Promise<Blob> {
    if (!isStoreHydrated()) throw new Error("Avatar history store is not loaded");
    const users: Record<string, AvatarRecord[]> = {};
    for (const [userId, entry] of Object.entries(history)) users[userId] = entry.records;

    const entries: Array<{ userId: string; rec: AvatarRecord; }> = [];
    for (const [userId, recs] of Object.entries(users)) {
        for (const rec of recs) if (rec.hasBlob) entries.push({ userId, rec });
    }
    const total = entries.length;

    // Built as Blob parts instead of one JSON string: a history with many local
    // copies would otherwise duplicate the whole base64 payload in memory just
    // to concatenate it. Each image is still materialised once, but there is no
    // second full-file string.
    const parts: BlobPart[] = [
        "{\"version\":", String(EXPORT_VERSION),
        ",\"exportedAt\":", String(Date.now()),
        ",\"users\":", JSON.stringify(users),
        ",\"blobs\":{"
    ];
    let first = true;
    for (let i = 0; i < entries.length; i++) {
        if (i % 8 === 0 || i === total - 1) onProgress?.(i + 1, total);
        const { userId, rec } = entries[i];
        const blob = await get<Blob>(blobKeyFor(userId, rec.hash));
        if (!blob) continue;
        const dataUrl = await blobToDataUrl(blob);
        const key = `${userId}:${rec.hash}`;
        parts.push(`${first ? "" : ","}${JSON.stringify(key)}:${JSON.stringify(dataUrl)}`);
        first = false;
    }
    parts.push("}}");
    return new Blob(parts, { type: "application/json" });
}

const IMPORT_HASH_RE = /^(a_)?[0-9a-f]{32}$/i;
// Snowflakes only: the key indexes `history` directly, so "__proto__" and
// friends must never get that far.
const IMPORT_USER_ID_RE = /^\d{15,21}$/;
const IMPORT_AVATAR_ID_RE = /^\d{15,21}$/;
const IMPORT_BLOB_RE = /^data:image\/(png|gif|webp);base64,/i;
const MAX_IMPORT_DATA_URL_CHARS = Math.ceil(BLOB_BUDGET_BYTES * 4 / 3) + 2_048;
const VALID_FORMATS: ReadonlySet<string> = new Set(["png", "gif", "webp"]);

function isNonNegativeFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isValidRecord(v: unknown): v is AvatarRecord {
    if (!v || typeof v !== "object") return false;
    const r = v as Partial<AvatarRecord>;
    return typeof r.hash === "string" && IMPORT_HASH_RE.test(r.hash)
        && typeof r.timestamp === "number" && Number.isFinite(r.timestamp)
        && r.timestamp >= IMPORT_MIN_TIMESTAMP_MS
        && typeof r.format === "string" && VALID_FORMATS.has(r.format)
        && isNonNegativeFiniteNumber(r.size)
        && typeof r.hasBlob === "boolean"
        && isNonNegativeFiniteNumber(r.width)
        && isNonNegativeFiniteNumber(r.height);
}

/** Rebuilds the object from known fields only. Imported JSON must not smuggle
 *  arbitrary properties into history, and future timestamps must not sit at the
 *  top of the list forever. */
function sanitizeRecord(v: unknown, now: number): AvatarRecord | null {
    if (!isValidRecord(v)) return null;
    const r = v as AvatarRecord;
    return {
        hash: r.hash.toLowerCase(),
        avatarId: typeof r.avatarId === "string" && IMPORT_AVATAR_ID_RE.test(r.avatarId) ? r.avatarId : undefined,
        timestamp: Math.min(r.timestamp, now),
        format: r.format,
        size: Math.min(r.size, BLOB_BUDGET_BYTES),
        hasBlob: false,
        // Imported dimensions are untrusted metadata; the real dimensions are
        // filled in when the embedded or CDN blob is decoded (measureIfNeeded).
        width: 0,
        height: 0,
    };
}

export async function parseImport(data: string, onProgress?: (done: number, total: number) => void): Promise<number> {
    if (!isStoreHydrated()) throw new Error("Avatar history store is not loaded");
    if (data.length > IMPORT_MAX_FILE_BYTES) throw new Error("Avatar history file is too large");
    const parsed = JSON.parse(data) as {
        version?: number;
        users?: Record<string, unknown>;
        blobs?: Record<string, unknown>;
    };
    if (parsed.version !== EXPORT_VERSION || !parsed.users
        || typeof parsed.users !== "object" || Array.isArray(parsed.users)) {
        throw new Error("Invalid avatar history file");
    }

    const userEntries = Object.entries(parsed.users);
    if (userEntries.length > IMPORT_MAX_USERS) throw new Error("Avatar history file has too many users");

    let totalRecords = 0;
    for (const [, recs] of userEntries) {
        if (Array.isArray(recs)) totalRecords += recs.length;
    }
    if (totalRecords > IMPORT_MAX_RECORDS) throw new Error("Avatar history file has too many records");

    const blobs = parsed.blobs && typeof parsed.blobs === "object" && !Array.isArray(parsed.blobs)
        ? parsed.blobs as Record<string, unknown>
        : {};
    // Normalize blob keys once: old exports may carry a hash in its original
    // casing while imported records are normalized to lowercase.
    const blobData = new Map<string, string>();
    let blobEntries = 0;
    for (const [key, value] of Object.entries(blobs)) {
        if (++blobEntries > IMPORT_MAX_RECORDS) throw new Error("Avatar history file has too many embedded images");
        if (typeof value !== "string") continue;
        const separator = key.indexOf(":");
        if (separator <= 0) continue;
        const userId = key.slice(0, separator);
        const hash = key.slice(separator + 1).toLowerCase();
        blobData.set(`${userId}:${hash}`, value);
    }
    const now = Date.now();
    // A reset, restart or stop while the import awaits (IndexedDB, data-URL
    // decode) supersedes it; every write and the rollback check this generation
    // so a stale import can never repopulate the fresh store.
    const generation = getStoreGeneration();
    const isStale = (): boolean => generation !== getStoreGeneration() || !isStoreHydrated();
    const assertLive = (): void => {
        if (isStale()) throw new Error("Avatar history changed during import");
    };
    let imported = 0;
    let changed = false;
    const snapshots = new Map<string, UserHistory | undefined>();
    const importedBlobKeys: string[] = [];
    const totalBlobs = blobData.size;
    let processedBlobs = 0;
    const reportProgress = (): void => {
        processedBlobs++;
        if (processedBlobs % 8 === 0 || processedBlobs === totalBlobs) {
            onProgress?.(processedBlobs, totalBlobs);
        }
    };

    const importBlob = async (userId: string, rec: AvatarRecord, allowExisting: boolean): Promise<void> => {
        if (isStale()) return;
        const rawDataUrl = blobData.get(`${userId}:${rec.hash.toLowerCase()}`);
        if (typeof rawDataUrl !== "string" || !IMPORT_BLOB_RE.test(rawDataUrl)
            || rawDataUrl.length > MAX_IMPORT_DATA_URL_CHARS) return;
        const key = blobKeyFor(userId, rec.hash);
        if (!allowExisting && await get<Blob>(key)) return;
        if (isStale()) return;
        try {
            const blob = await (await fetch(rawDataUrl)).blob();
            if (isStale()) return;
            const type = (blob.type ?? "").toLowerCase();
            if (!/^image\/(png|gif|webp)$/.test(type)) return;
            if (blob.size > BLOB_BUDGET_BYTES) {
                updateRecord(userId, rec, { size: blob.size });
                return;
            }
            measureIfNeeded(userId, rec, blob);
            const stored = await cacheBlobWithinBudget(userId, rec, key, blob);
            if (stored) {
                importedBlobKeys.push(key);
                if (isStale()) return;
                changed = true;
            } else {
                if (isStale()) return;
                updateRecord(userId, rec, { size: blob.size });
            }
        } catch (e) {
            log.debug("parseImport blob decode failed", userId, rec.hash, e);
        } finally {
            reportProgress();
        }
    };

    try {
        for (const [userId, recs] of userEntries) {
            assertLive();
            if (!IMPORT_USER_ID_RE.test(userId) || !Array.isArray(recs)) continue;
            const existing = getHistory(userId);
            const fresh: AvatarRecord[] = [];
            for (const rec of recs) {
                const clean = sanitizeRecord(rec, now);
                if (!clean) continue;
                if (existing.some(r => sameHash(r.hash, clean.hash)) || fresh.some(r => sameHash(r.hash, clean.hash))) continue;
                fresh.push(clean);
            }
            // Re-importing an export must be able to restore local copies for
            // records that are already in history (missing blob or no blob yet).
            for (const rec of existing) {
                if (!blobData.has(`${userId}:${rec.hash.toLowerCase()}`)) continue;
                const key = blobKeyFor(userId, rec.hash);
                const storedBlob = rec.hasBlob ? await get<Blob>(key) : null;
                assertLive();
                if (storedBlob) continue;
                if (!snapshots.has(userId)) snapshots.set(userId, history[userId]);
                const beforeKeys = importedBlobKeys.length;
                await importBlob(userId, rec, false);
                if (importedBlobKeys.length > beforeKeys) {
                    imported++;
                    changed = true;
                }
            }
            if (!fresh.length) continue;
            assertLive();
            // Re-read and merge into the *live* record list: an observation
            // recorded while the loops above awaited must not be dropped by
            // assigning the pre-await `existing` snapshot.
            const current = getHistory(userId);
            const additions = fresh.filter(clean => !current.some(r => sameHash(r.hash, clean.hash)));
            // An imported hash may also have been observed live during the
            // awaits; restore its embedded copy even though no record is added.
            const newlyObserved = fresh.filter(clean => {
                if (!blobData.has(`${userId}:${clean.hash.toLowerCase()}`)) return false;
                const live = current.find(r => sameHash(r.hash, clean.hash));
                return live != null && !live.hasBlob;
            });
            if (!additions.length && !newlyObserved.length) continue;
            if (!snapshots.has(userId)) snapshots.set(userId, history[userId]);
            if (additions.length) {
                // Keep the local lastSeenAt: imported records are historical and carry no
                // observation time, so they must not look "confirmed" to the sweep.
                const records = [...current, ...additions].sort((a, b) => b.timestamp - a.timestamp);
                history[userId] = { records, lastSeenAt: getLastSeenAt(userId) };
                imported += additions.length;
                changed = true;
            }
            for (const rec of additions) {
                assertLive();
                await importBlob(userId, rec, false);
            }
            for (const clean of newlyObserved) {
                assertLive();
                const live = getHistory(userId).find(r => sameHash(r.hash, clean.hash));
                if (!live || live.hasBlob) continue;
                const beforeKeys = importedBlobKeys.length;
                await importBlob(userId, live, false);
                if (importedBlobKeys.length > beforeKeys) {
                    imported++;
                    changed = true;
                }
            }
        }
        if (!changed) return 0;
        assertLive();
        notifyListeners();
        await persistHistory();
        onProgress?.(totalBlobs, totalBlobs);
        return imported;
    } catch (e) {
        // All-or-nothing: restore the pre-import in-memory state and remove
        // blob copies this import managed to cache before the failure. A stale
        // import (reset/stop in between) must not restore its old snapshot over
        // the newer store.
        const live = !isStale();
        if (live) {
            for (const [userId, previous] of snapshots) {
                if (previous) history[userId] = previous;
                else delete history[userId];
            }
            notifyListeners();
        }
        if (importedBlobKeys.length) {
            await delMany(importedBlobKeys).catch(err =>
                log.warn("Rolling back imported avatar blobs failed", err));
        }
        // A coalesced flush may already have written part of the import to
        // disk; persist the restored snapshot so a restart does not resurrect it.
        if (live) {
            await persistHistory().catch(err =>
                log.warn("Rolling back avatar history import failed to persist", err));
        }
        throw e;
    }
}
