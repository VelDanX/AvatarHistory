/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { del, delMany, get, set } from "@api/DataStore";
import { Logger } from "@utils/Logger";
import { React } from "@webpack/common";

import { LAST_SEEN_FLUSH_INTERVAL_MS, SEEN_FLUSH_INTERVAL_MS } from "../config";
// Intentional cycle history <-> blobs. Both modules only reference each other's
// function declarations at runtime, so ESM handles it. Do not "fix" by inlining.
import { cancelBlobFetches, fetchAvatarBlob, revokeBlobObjectUrl } from "./blobs";
import {
    AvatarHistory,
    AvatarRecord,
    blobKeyFor,
    HISTORY_KEY,
    HISTORY_VERSION,
    sameHash,
    StoredHistory,
    TRACKED_KEY,
    UserHistory
} from "./types";

const log = new Logger("AvatarHistory");

export const history: AvatarHistory = {};
export let trackedUsers = new Set<string>();
let trackedMutationChain: Promise<void> = Promise.resolve();
let trackedEpoch = 0;

const EMPTY_HISTORY: AvatarRecord[] = [];

/** Read-only: does not create an entry, so viewing a profile cannot pollute the store. */
export function getHistory(userId: string): AvatarRecord[] {
    return history[userId]?.records ?? [];
}

/** When we last confirmed this user's current avatar, or 0 if never. */
export function getLastSeenAt(userId: string): number {
    return history[userId]?.lastSeenAt ?? 0;
}

export function isTracked(userId: string): boolean {
    return trackedUsers.has(userId);
}

/**
 * Immutable update (new array, new record) — this is what makes
 * useSyncExternalStore notice.
 *
 * `patch` is required on purpose. Records are replaced wholesale, so an async
 * caller can hold a reference that is no longer in the array; hash is the
 * per-user identity, so we fall back to it and apply the patch over the *live*
 * record. Spreading the stale one instead would resurrect fields it has moved on
 * from. Requiring the patch means a caller can never silently lose an in-place
 * mutation to a record that went stale during an await — that is the only way to
 * write, so `records` is never mutated outside a freshly built import record.
 */
export function updateRecord(userId: string, rec: AvatarRecord, patch: Partial<AvatarRecord>): void {
    if (!storeHydrated) return;
    const entry = history[userId];
    if (!entry) return;
    const i = entry.records.findIndex(r => r === rec || sameHash(r.hash, rec.hash));
    if (i === -1) return;
    const base = entry.records[i];
    // No-op guard. The cached-blob read path (fetchAvatarBlob) and repeated
    // identical patches (hasBlob/size/width/height/avatarId) otherwise rebuild
    // the records array, re-serialize the *whole* history and notify on every
    // profile/lightbox open — a write that changes nothing but the store cost.
    // Keyed compare so a new patched field stays covered automatically.
    let changed = false;
    for (const k of Object.keys(patch) as Array<keyof AvatarRecord>) {
        if (base[k] !== patch[k]) {
            changed = true;
            break;
        }
    }
    if (!changed) return;
    writeRecord(userId, entry, i, { ...base, ...patch });
}

function writeRecord(userId: string, entry: UserHistory, i: number, next: AvatarRecord): void {
    const records = entry.records.slice();
    records[i] = next;
    history[userId] = { records, lastSeenAt: entry.lastSeenAt };
    markHistoryDirty();
    notifyListeners();
}

function enqueueTrackedMutation(run: () => Promise<void>): Promise<void> {
    const operation = trackedMutationChain.then(run);
    trackedMutationChain = operation.catch(() => { });
    return operation;
}

export async function setTracked(userId: string, on: boolean): Promise<void> {
    const epoch = trackedEpoch;
    // Serialize toggles: two quick clicks otherwise both snapshot the same old
    // Set and the slower write can resurrect a stale tracking state.
    return enqueueTrackedMutation(async () => {
        // A reset/load happened after this action was requested. Its intent is
        // stale — the cleared set is the new truth.
        if (epoch !== trackedEpoch) return;
        if (!storeHydrated) throw new Error("Avatar history store is not loaded");
        const next = new Set(trackedUsers);
        if (on) next.add(userId);
        else next.delete(userId);
        if (next.size === trackedUsers.size && [...next].every(id => trackedUsers.has(id))) return;
        // Persist first. On failure memory, UI and disk all stay on the old
        // value instead of a silent in-memory-only toggle.
        await persistTrackedSet(next);
        // A reset may have begun while the write was in flight. Do not put its
        // old snapshot back into memory; the reset's queued clear is next in
        // this chain and owns the final state.
        if (epoch !== trackedEpoch) return;
        trackedUsers = next;
        notifyTrackedListeners();
    });
}

export async function getTrackedUsers(): Promise<string[]> {
    return [...trackedUsers];
}

/** A stored user entry in either the v2 ({records, lastSeenAt}) or the legacy (array) shape. */
function toUserHistory(value: unknown): UserHistory | null {
    if (Array.isArray(value)) {
        const records = value.filter(r => r && typeof r === "object" && typeof (r as AvatarRecord).hash === "string");
        return records.length ? { records, lastSeenAt: 0 } : null;
    }
    if (!value || typeof value !== "object") return null;
    const { records, lastSeenAt } = value as Partial<UserHistory>;
    if (!Array.isArray(records)) return null;
    // An entry with no records is still meaningful: it records that a user with
    // Discord's default avatar was confirmed. Keeping it stops the sweep from
    // treating that user as never seen after every restart.
    if (!records.length && !(typeof lastSeenAt === "number" && lastSeenAt > 0)) return null;
    return { records, lastSeenAt: typeof lastSeenAt === "number" ? lastSeenAt : 0 };
}

/** Accepts every shape the store has held and returns v2. v0 is a bare
 *  `{ id: AvatarRecord[] }` — Discord IDs are numeric, so a literal "users" key
 *  cannot collide with a real user. */
function migrateStoredHistory(raw: unknown): AvatarHistory | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const source = "users" in raw ? (raw as { users: unknown }).users : raw;
    if (!source || typeof source !== "object" || Array.isArray(source)) return undefined;

    const out: AvatarHistory = {};
    for (const [userId, value] of Object.entries(source as Record<string, unknown>)) {
        const entry = toUserHistory(value);
        if (entry) out[userId] = entry;
    }
    return Object.keys(out).length ? out : undefined;
}

let storeLoadGeneration = 0;
let storeHydrated = false;

/** Whether a successful loadStore() has installed an on-disk snapshot in memory.
 *  Until then, writes must be refused: persisting a pre-load in-memory history
 *  would replace the stored one with a partial view. */
export function isStoreHydrated(): boolean {
    return storeHydrated;
}

export function markStoreUnloaded(): void {
    storeHydrated = false;
    trackedEpoch++;
}

/** Identifies the current store lifetime. Async collectors compare it after
 *  awaits so a reset, restart or stop cannot finish with a stale write. */
export function getStoreGeneration(): number {
    return storeLoadGeneration;
}

export function invalidateStoreOperations(): void {
    storeLoadGeneration++;
}

export async function loadStore(waitFor?: Promise<void>): Promise<boolean> {
    const loadGeneration = ++storeLoadGeneration;
    storeHydrated = false;
    const startedAt = Date.now();
    // A stop() flush or a previous lifecycle's write may still be in flight.
    // Let it finish before reading, or the read could miss what it just saved.
    if (waitFor) await waitFor;
    if (loadGeneration !== storeLoadGeneration) return storeHydrated;
    const [h, t] = await Promise.all([
        get<unknown>(HISTORY_KEY),
        get<string[] | undefined>(TRACKED_KEY)
    ]);
    if (loadGeneration !== storeLoadGeneration) return storeHydrated;
    const users = migrateStoredHistory(h);
    // The read owns the snapshot. Drop whatever the previous lifecycle left in
    // memory before installing it, so a reload cannot merge stale records into
    // freshly loaded data.
    for (const key of Object.keys(history)) delete history[key];
    trackedEpoch++;
    trackedUsers = new Set();
    if (users) {
        for (const [userId, entry] of Object.entries(users)) history[userId] = entry;
    }
    if (t) trackedUsers = new Set(t.filter(id => typeof id === "string" && id));
    // Both reads succeeded and their snapshot is installed; only now may UI
    // and manual actions mutate it.
    storeHydrated = true;
    if (users) {
        // Rewrite once so the next start reads v2 directly. A failed rewrite is
        // not a failed read: keep the usable in-memory store and let the normal
        // write path report the problem instead of blocking all collectors.
        await persistHistory().catch(e => log.warn("Rewriting migrated avatar history failed", e));
        if (loadGeneration !== storeLoadGeneration) return storeHydrated;
    }
    let records = 0;
    for (const entry of Object.values(history)) records += entry.records.length;
    log.info(`Store loaded in ${Date.now() - startedAt}ms: ${Object.keys(history).length} user(s), ${records} record(s)`);
    notifyListeners();
    notifyTrackedListeners();
    return true;
}

// One coalesced flush covers *every* history mutation (records and lastSeenAt):
// persistHistory() writes the whole object, which is O(total history size), so a
// burst — gap-fill, a gateway event batch, an import — must not become one full
// re-serialization per change. `history` stays the source of truth for reads;
// this is durability only, forced on stop and on the load/reset/clear paths.
let historyDirty = false;
let historyFlushTimer: ReturnType<typeof setTimeout> | null = null;
let historyFlushDue = 0;
// Serializes writes: two full-history persists must never reach DataStore out of
// order, or an older snapshot could land last, and concurrent writes to one IDB
// key must not step on each other.
let persistChain: Promise<void> = Promise.resolve();

function queuePersist(): Promise<void> {
    if (!storeHydrated) {
        return Promise.reject(new Error("Avatar history store is not loaded"));
    }
    // The returned promise rejects so a user-initiated clear/reset/import can
    // report a failed durable write. The *chain* itself is kept resolved, or a
    // single failure would poison every later write and surface as an
    // unhandled rejection from the coalescing timer.
    const write = persistChain.then(() => {
        const payload: StoredHistory = { version: HISTORY_VERSION, users: history };
        return set(HISTORY_KEY, payload);
    });
    persistChain = write.catch(e => {
        // Keep the change marked dirty so a later flush (shutdown included) can
        // retry it instead of treating a failed write as already saved.
        historyDirty = true;
        log.warn("Writing avatar history failed", e);
    });
    return write;
}

/** Force a durable write now (awaited by the load / reset / clear paths). */
export function persistHistory(): Promise<void> {
    historyDirty = false;
    if (historyFlushTimer != null) {
        clearTimeout(historyFlushTimer);
        historyFlushTimer = null;
    }
    historyFlushDue = 0;
    return queuePersist();
}

function scheduleHistoryFlush(delayMs: number): void {
    historyDirty = true;
    const due = Date.now() + delayMs;
    if (historyFlushTimer != null) {
        // An earlier pending flush already covers this change; never delay it.
        if (historyFlushDue <= due) return;
        clearTimeout(historyFlushTimer);
    }
    historyFlushDue = due;
    historyFlushTimer = setTimeout(() => {
        historyFlushTimer = null;
        historyFlushDue = 0;
        historyDirty = false;
        void queuePersist().catch(() => { });
    }, delayMs);
}

/** Mark the store changed (records: flush soon). */
export function markHistoryDirty(): void {
    scheduleHistoryFlush(SEEN_FLUSH_INTERVAL_MS);
}

/** Only the invisible `lastSeenAt` watermark changed: defer the full-history
 *  serialize so chat traffic does not force a write every five seconds. */
function markLastSeenDirty(): void {
    scheduleHistoryFlush(LAST_SEEN_FLUSH_INTERVAL_MS);
}

/** Flush pending writes if any. Called on plugin stop. */
export async function flushHistory(): Promise<void> {
    if (historyFlushTimer != null) {
        clearTimeout(historyFlushTimer);
        historyFlushTimer = null;
    }
    historyFlushDue = 0;
    if (!historyDirty) {
        // A coalesced write may still be in flight; shutdown must not finish
        // before it settles even though there is nothing new to persist. If
        // that write fails, its catch re-marks the store dirty — retry once.
        await persistChain;
        if (historyDirty) await persistHistory();
        return;
    }
    await persistHistory();
}

/** Confirms a user's current avatar. Writes are coalesced: in memory immediately,
 *  flushed at most once per interval. */
export function setLastSeen(userId: string, at = Date.now()): void {
    if (!storeHydrated) return;
    const entry = history[userId];
    if (!entry) {
        // A user on Discord's default avatar has no record to attach the
        // watermark to. Keep an empty entry so they do not stay permanently
        // "never confirmed" and clog the head of every sweep. No notify: the
        // watermark is invisible, and a member-chunk fan-out can create
        // hundreds of these in one burst.
        history[userId] = { records: [], lastSeenAt: at };
        markLastSeenDirty();
        return;
    }
    if (entry.lastSeenAt === at) return;
    // Safe to mutate in place: the records array reference is untouched, so
    // useSyncExternalStore snapshots stay stable and don't re-render.
    entry.lastSeenAt = at;
    markLastSeenDirty();
}

export async function persistTrackedSet(next: Set<string> = trackedUsers): Promise<void> {
    await set(TRACKED_KEY, [...next]);
}

const listeners = new Set<() => void>();
let historyRevision = 0;

/** Monotonic revision bumped by every history notification. Components that
 *  derive expensive lists from the whole store memoize on it instead of
 *  re-deriving on every unrelated render or blob-cache notification. */
export function getHistoryRevision(): number {
    return historyRevision;
}

export function notifyListeners(): void {
    historyRevision++;
    for (const listener of [...listeners]) {
        try {
            listener();
        } catch (e) {
            log.warn("Avatar history listener failed", e);
        }
    }
}

export function subscribeHistory(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function useHistoryRevision(): number {
    return React.useSyncExternalStore(
        subscribeHistory,
        () => historyRevision
    );
}

const trackedListeners = new Set<() => void>();

function notifyTrackedListeners(): void {
    for (const listener of [...trackedListeners]) {
        try {
            listener();
        } catch (e) {
            log.warn("Avatar history tracked listener failed", e);
        }
    }
}

export function subscribeTracked(listener: () => void): () => void {
    trackedListeners.add(listener);
    return () => {
        trackedListeners.delete(listener);
    };
}

export async function recordAvatarSeen(userId: string, rec: AvatarRecord): Promise<void> {
    if (!storeHydrated) throw new Error("Avatar history store is not loaded");
    const entry = history[userId];
    const recs = entry?.records ?? [];
    const existing = recs.find(r => sameHash(r.hash, rec.hash));
    if (existing) {
        // An older observation moves a record down. A fresh observation moves
        // it up only when another hash is currently newest (A → B → A); merely
        // confirming the already-current hash must not rewrite its history date.
        if (rec.timestamp < existing.timestamp || (rec.timestamp > existing.timestamp && recs[0] !== existing)) {
            // One pass, one notify: `updateRecord` already persists and notifies,
            // so sorting on top would render twice and leave the order unpersisted.
            const i = recs.indexOf(existing);
            const patched: AvatarRecord = {
                ...existing,
                // Keep the authoritative format found by the CDN probe/blob
                // (a live observation only guesses gif/png from the hash prefix).
                avatarId: rec.avatarId ?? existing.avatarId,
                timestamp: rec.timestamp,
            };
            const next = recs.slice();
            next[i] = patched;
            next.sort((a, b) => b.timestamp - a.timestamp);
            history[userId] = { records: next, lastSeenAt: entry.lastSeenAt };
            markHistoryDirty();
            notifyListeners();
        }
        return;
    }
    const records = rec.timestamp > (recs[0]?.timestamp ?? -Infinity)
        ? [rec, ...recs]
        : [...recs, rec].sort((a, b) => b.timestamp - a.timestamp);
    history[userId] = { records, lastSeenAt: entry?.lastSeenAt ?? 0 };
    markHistoryDirty();
    notifyListeners();
}

export async function removeRecord(userId: string, rec: AvatarRecord): Promise<boolean> {
    if (!storeHydrated) return false;
    const entry = history[userId];
    // The caller may have held rec across an async CDN check while metadata
    // replaced the immutable object. Hash identity selects the live record.
    const live = entry?.records.find(r => r === rec || sameHash(r.hash, rec.hash));
    if (!entry || !live) return false;
    cancelBlobFetches(userId, [live]);
    // Delete the copy before mutating memory: if IndexedDB fails, the record
    // must stay visible and unchanged in both memory and UI.
    await del(blobKeyFor(userId, live.hash));

    const currentEntry = history[userId];
    const current = currentEntry?.records.find(r => r === live || sameHash(r.hash, live.hash));
    if (!currentEntry || !current) {
        revokeBlobObjectUrl(userId, live);
        return false;
    }
    // A live A → B → A observation may have moved this exact hash back to the
    // top while its blob was being deleted. It is a new observation, not the
    // stale target this call started with, so do not erase it. The new copy may
    // still be in flight; clear hasBlob and let it land instead of pretending
    // the freshly deleted blob is still cached.
    if (current.timestamp !== live.timestamp) {
        updateRecord(userId, current, { hasBlob: false });
        void fetchAvatarBlob(userId, current);
        return false;
    }
    const next = currentEntry.records.filter(r => r !== current);
    if (next.length) history[userId] = { records: next, lastSeenAt: currentEntry.lastSeenAt };
    else delete history[userId];
    revokeBlobObjectUrl(userId, current);
    markHistoryDirty();
    notifyListeners();
    return true;
}

/**
 * Bulk deletion for gallery multi-select: one IndexedDB batch and one store
 * notification instead of N sequential deletes/re-renders.
 * The captured identities are re-checked against the live entry after the
 * await, matching `removeRecord`'s stale-target protection.
 */
export async function removeRecords(
    targets: Array<{ userId: string; rec: AvatarRecord; }>
): Promise<number> {
    if (!storeHydrated || !targets.length) return 0;
    const byUser = new Map<string, AvatarRecord[]>();
    const blobKeys: string[] = [];
    for (const { userId, rec } of targets) {
        const entry = history[userId];
        if (!entry) continue;
        const live = entry.records.find(r => r === rec || sameHash(r.hash, rec.hash));
        if (!live) continue;
        const list = byUser.get(userId) ?? [];
        if (list.some(r => r === live || sameHash(r.hash, live.hash))) continue;
        list.push(live);
        byUser.set(userId, list);
        blobKeys.push(blobKeyFor(userId, live.hash));
    }
    if (!byUser.size) return 0;

    for (const [userId, recs] of byUser) cancelBlobFetches(userId, recs);
    await delMany(blobKeys);

    let removed = 0;
    for (const [userId, recs] of byUser) {
        const currentEntry = history[userId];
        if (!currentEntry) continue;
        const captured = new Set(recs.map(recordIdentity));
        const capturedHashes = new Set(recs.map(r => r.hash.toLowerCase()));
        const kept: AvatarRecord[] = [];
        for (const rec of currentEntry.records) {
            if (captured.has(recordIdentity(rec))) {
                revokeBlobObjectUrl(userId, rec);
                removed++;
            } else {
                kept.push(rec);
            }
        }
        if (!kept.length) delete history[userId];
        else if (kept.length !== currentEntry.records.length) {
            history[userId] = { records: kept, lastSeenAt: currentEntry.lastSeenAt };
        }
        // A fresh sighting of a deleted hash may have been recorded while the
        // batch delete was awaiting IndexedDB. Its blob key was still in the
        // deletion batch, so the surviving record now claims a copy that is
        // gone; clear the flag and let it re-download.
        for (const rec of kept) {
            if (!rec.hasBlob || !capturedHashes.has(rec.hash.toLowerCase())) continue;
            updateRecord(userId, rec, { hasBlob: false });
            void fetchAvatarBlob(userId, rec);
        }
    }
    if (removed) {
        markHistoryDirty();
        notifyListeners();
    }
    return removed;
}

/** Identity of one observation: metadata patches keep the timestamp, while a
 *  genuinely new sighting of the same hash gets a new one. */
function recordIdentity(rec: AvatarRecord): string {
    return `${rec.hash.toLowerCase()}:${rec.timestamp}`;
}

/** Drops a user's whole history, blobs included — an orphaned blob is unreachable. */
export async function clearUserHistory(userId: string): Promise<void> {
    if (!storeHydrated) throw new Error("Avatar history store is not loaded");
    const recs = getHistory(userId);
    if (!recs.length) {
        // Empty entries exist for users confirmed on Discord's default avatar.
        // Clearing their history still means dropping that watermark.
        if (history[userId]) {
            delete history[userId];
            notifyListeners();
            await persistHistory();
        }
        return;
    }
    // Capture which observations this clear owns. Records observed after this
    // point (a gateway event during the awaits below) must survive: deleting the
    // whole entry afterwards used to erase them without their blobs.
    const captured = new Set(recs.map(recordIdentity));
    const capturedHashes = new Set(recs.map(r => r.hash.toLowerCase()));
    // Block in-flight writes before the first await, so a completed CDN fetch
    // cannot restore a copy while this deletion is still in progress.
    cancelBlobFetches(userId, recs);
    // lastSeenAt goes with the entry: with no records there is nothing to confirm.
    await delMany(recs.map(r => blobKeyFor(userId, r.hash)));
    for (const r of recs) revokeBlobObjectUrl(userId, r);

    const currentEntry = history[userId];
    if (currentEntry) {
        const survivors = currentEntry.records.filter(r => !captured.has(recordIdentity(r)));
        if (survivors.length) {
            history[userId] = { records: survivors, lastSeenAt: currentEntry.lastSeenAt };
        } else {
            delete history[userId];
        }
        for (const rec of survivors) {
            // The blob key is per hash, so a fresh sighting of the same avatar
            // may just have lost its copy to the deletion above. Repair it.
            if (capturedHashes.has(rec.hash.toLowerCase())) {
                updateRecord(userId, rec, { hasBlob: false });
                void fetchAvatarBlob(userId, rec);
            }
        }
    }
    // Reflect the completed in-memory clear even if the durable write below
    // fails; the caller shows a failure toast rather than leaving a lying UI.
    notifyListeners();
    await persistHistory();
}

export async function resetAllHistory(): Promise<void> {
    if (!storeHydrated) throw new Error("Avatar history store is not loaded");
    // A snapshot still being read belongs to the pre-reset state and must not
    // repopulate either history or the tracked set after this reset completes.
    invalidateStoreOperations();
    const blobKeys: string[] = [];
    for (const [userId, entry] of Object.entries(history)) {
        cancelBlobFetches(userId, entry.records);
        for (const r of entry.records) {
            blobKeys.push(blobKeyFor(userId, r.hash));
            revokeBlobObjectUrl(userId, r);
        }
    }
    // Make the reset point synchronous: events after it are new observations,
    // while every collector that started before it carries the old generation.
    // Leaving the old entries writable until after delMany would let a new
    // record land outside the deletion snapshot and then be erased as stale.
    for (const k of Object.keys(history)) delete history[k];
    // Supersede any tracking write already in flight, then queue the clear
    // behind it: otherwise a slow toggle could restore the old set in memory
    // after this erase.
    trackedEpoch++;
    trackedUsers = new Set();
    const trackedPersist = enqueueTrackedMutation(async () => {
        await set(TRACKED_KEY, []);
    });
    notifyTrackedListeners();
    notifyListeners();
    try {
        // Promise.all (not sequential awaits): if the blob delete fails while
        // the tracked write is still pending, both promises still have a
        // handler, so the tracked write cannot surface as an unhandled
        // rejection after this function has already thrown.
        await Promise.all([delMany(blobKeys), trackedPersist]);
        await persistHistory();
    } catch (e) {
        // The UI has already been notified of the in-memory reset. Surface the
        // durable-write failure to the caller instead of pretending it saved.
        throw e;
    }
}

// ---------------------------------------------------------------------------
// React bindings. Snapshots must stay referentially stable while nothing changes,
// hence EMPTY_HISTORY and the immutable updates above.
// ---------------------------------------------------------------------------

export function useHistory(userId: string): AvatarRecord[] {
    return React.useSyncExternalStore(
        subscribeHistory,
        () => history[userId]?.records ?? EMPTY_HISTORY
    );
}

export function useTrackedUsers(): Set<string> {
    return React.useSyncExternalStore(
        subscribeTracked,
        () => trackedUsers
    );
}
