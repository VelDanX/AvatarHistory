/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { get, set } from "@api/DataStore";
import { log } from "@utils/Logger";

import { removeBlobForRecord } from "./blobs";
import { LAST_SEEN_FLUSH_INTERVAL_MS, SEEN_FLUSH_INTERVAL_MS } from "../config";
import {
    AvatarFormat,
    AvatarHistory,
    AvatarRecord,
    formatFromHash,
    HISTORY_KEY,
    HISTORY_VERSION,
    sameHash,
    StoredHistory,
    TRACKED_KEY,
    UserHistory
} from "./types";

export const history: AvatarHistory = {};
let trackedUsers = new Set<string>();
let trackedMutationChain: Promise<void> = Promise.resolve();
let trackedEpoch = 0;

const EMPTY_HISTORY: AvatarRecord[] = [];
const HASH_RE = /^(a_)?[0-9a-f]{32}$/i;
const SNOWFLAKE_RE = /^\d{15,21}$/;
const VALID_FORMATS: ReadonlySet<string> = new Set(["png", "gif", "webp"]);

/** Read-only: does not create an entry, so viewing a profile cannot pollute the store. */
export function getHistory(userId: string): AvatarRecord[] {
    return history[userId]?.records ?? EMPTY_HISTORY;
}

/** When we last confirmed this user's current avatar, or 0 if never. */
export function getLastSeenAt(userId: string): number {
    return history[userId]?.lastSeenAt ?? 0;
}

export function isTracked(userId: string): boolean {
    return trackedUsers.has(userId);
}

export function listTrackedUsers(): string[] {
    return [...trackedUsers];
}

/**
 * Immutable update (new array, new record). `patch` is applied over the live
 * record selected by hash identity, never over a stale reference held across
 * an await.
 */
export function updateRecord(userId: string, rec: AvatarRecord, patch: Partial<AvatarRecord>): void {
    if (!storeHydrated) return;
    const entry = history[userId];
    if (!entry) return;
    const i = entry.records.findIndex(r => r === rec || sameHash(r.hash, rec.hash));
    if (i === -1) return;
    const base = entry.records[i];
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
    return enqueueTrackedMutation(async () => {
        if (epoch !== trackedEpoch) return;
        if (!storeHydrated) throw new Error("Avatar history store is not loaded");
        const next = new Set(trackedUsers);
        if (on) next.add(userId);
        else next.delete(userId);
        if (next.size === trackedUsers.size && [...next].every(id => trackedUsers.has(id))) return;
        await persistTrackedSet(next);
        if (epoch !== trackedEpoch) return;
        trackedUsers = next;
        notifyListeners();
    });
}

function normalizeStoredRecord(raw: unknown): AvatarRecord | null {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Partial<AvatarRecord>;
    if (typeof r.hash !== "string" || !HASH_RE.test(r.hash)) return null;
    if (typeof r.timestamp !== "number" || !Number.isFinite(r.timestamp) || r.timestamp < 0) return null;
    const hash = r.hash.toLowerCase();
    const format: AvatarFormat = typeof r.format === "string" && VALID_FORMATS.has(r.format)
        ? r.format as AvatarFormat
        : formatFromHash(hash);
    const nonNegative = (value: unknown): number =>
        typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
    const avatarId = typeof r.avatarId === "string" && SNOWFLAKE_RE.test(r.avatarId) ? r.avatarId : undefined;
    return {
        hash,
        ...(avatarId ? { avatarId } : {}),
        timestamp: r.timestamp,
        format,
        size: nonNegative(r.size),
        hasBlob: r.hasBlob === true,
        width: nonNegative(r.width),
        height: nonNegative(r.height)
    };
}

function recordEquals(a: AvatarRecord, b: unknown): boolean {
    if (!b || typeof b !== "object") return false;
    const r = b as Partial<AvatarRecord>;
    return a.hash === r.hash
        && a.timestamp === r.timestamp
        && a.format === r.format
        && a.size === r.size
        && a.hasBlob === r.hasBlob
        && a.width === r.width
        && a.height === r.height
        && (a.avatarId ?? undefined) === (r.avatarId ?? undefined);
}

function normalizeRecords(rawRecords: unknown[]): { records: AvatarRecord[]; changed: boolean } {
    const records: AvatarRecord[] = [];
    const seen = new Set<string>();
    let changed = false;
    for (const raw of rawRecords) {
        const rec = normalizeStoredRecord(raw);
        if (!rec || seen.has(rec.hash)) {
            changed = true;
            continue;
        }
        seen.add(rec.hash);
        if (!recordEquals(rec, raw)) changed = true;
        records.push(rec);
    }
    records.sort((a, b) => b.timestamp - a.timestamp);
    if (!changed) {
        for (let i = 0; i < records.length; i++) {
            if (!recordEquals(records[i], rawRecords[i])) {
                changed = true;
                break;
            }
        }
    }
    return { records, changed };
}

/** A stored user entry in either the v2 ({records, lastSeenAt}) or the legacy (array) shape. */
function toUserHistory(value: unknown): { entry?: UserHistory; changed: boolean } {
    if (Array.isArray(value)) {
        const { records } = normalizeRecords(value);
        if (!records.length) return { changed: true };
        return { entry: { records, lastSeenAt: 0 }, changed: true };
    }
    if (!value || typeof value !== "object") return { changed: true };
    const { records: rawRecords, lastSeenAt } = value as Partial<UserHistory>;
    if (!Array.isArray(rawRecords)) return { changed: true };
    const { records, changed: recordsChanged } = normalizeRecords(rawRecords);
    const seenAt = typeof lastSeenAt === "number" && Number.isFinite(lastSeenAt) && lastSeenAt > 0 ? lastSeenAt : 0;
    if (!records.length && !seenAt) return { changed: true };
    const changed = recordsChanged || seenAt !== lastSeenAt || rawRecords.length !== records.length;
    return { entry: { records, lastSeenAt: seenAt }, changed };
}

interface MigratedHistory {
    users?: AvatarHistory;
    changed: boolean;
}

/** Accepts every shape the store has held and returns v2. */
function migrateStoredHistory(raw: unknown): MigratedHistory {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { changed: false };
    const obj = raw as Record<string, unknown>;
    let source: unknown;
    let changed = false;
    if (Object.hasOwn(obj, "users")) {
        source = obj.users;
        changed = obj.version !== HISTORY_VERSION;
    } else {
        // v0 has a bare `{ id: AvatarRecord[] }` map.
        source = raw;
        changed = true;
    }
    if (!source || typeof source !== "object" || Array.isArray(source)) return { changed: false };
    const out: AvatarHistory = {};
    for (const [userId, value] of Object.entries(source as Record<string, unknown>)) {
        if (!SNOWFLAKE_RE.test(userId)) {
            changed = true;
            continue;
        }
        const migrated = toUserHistory(value);
        if (migrated.changed) changed = true;
        if (migrated.entry) out[userId] = migrated.entry;
    }
    return { users: Object.keys(out).length ? out : undefined, changed };
}

let storeLoadGeneration = 0;
let storeHydrated = false;

/** Whether a successful loadStore() has installed an on-disk snapshot in memory. */
export function isStoreHydrated(): boolean {
    return storeHydrated;
}

export function markStoreUnloaded(): void {
    storeHydrated = false;
    trackedEpoch++;
}

/** Identifies the current store lifetime for async collectors. */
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
    if (waitFor) await waitFor;
    if (loadGeneration !== storeLoadGeneration) return storeHydrated;
    const [h, t] = await Promise.all([
        get<unknown>(HISTORY_KEY),
        get<string[] | undefined>(TRACKED_KEY)
    ]);
    if (loadGeneration !== storeLoadGeneration) return storeHydrated;

    const migrated = migrateStoredHistory(h);
    for (const key of Object.keys(history)) delete history[key];
    trackedEpoch++;
    trackedUsers = new Set();
    if (migrated.users) {
        for (const [userId, entry] of Object.entries(migrated.users)) history[userId] = entry;
    }
    if (Array.isArray(t)) {
        trackedUsers = new Set(t.filter((id): id is string => typeof id === "string" && SNOWFLAKE_RE.test(id)));
    }
    storeHydrated = true;
    if (migrated.changed) {
        await persistHistory().catch(e => log.warn("Rewriting migrated avatar history failed", e));
        if (loadGeneration !== storeLoadGeneration) return storeHydrated;
    }
    let records = 0;
    for (const entry of Object.values(history)) records += entry.records.length;
    log.info(`Store loaded in ${Date.now() - startedAt}ms: ${Object.keys(history).length} user(s), ${records} record(s)`);
    notifyListeners();
    return true;
}

let historyDirty = false;
let historyFlushTimer: number | null = null;
let historyFlushDue = 0;
let persistChain: Promise<void> = Promise.resolve();

function queuePersist(): Promise<void> {
    if (!storeHydrated) {
        return Promise.reject(new Error("Avatar history store is not loaded"));
    }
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

/** Force a durable write now. */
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

/** Only the invisible `lastSeenAt` watermark changed. */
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
        // A coalesced write may still be in flight; if it fails its catch
        // re-marks the store dirty, so retry once before shutdown completes.
        await persistChain;
        if (historyDirty) await persistHistory();
        return;
    }
    await persistHistory();
}

/** Confirms a user's current avatar. Writes are coalesced. */
export function setLastSeen(userId: string, at = Date.now()): void {
    if (!storeHydrated) return;
    const entry = history[userId];
    if (!entry) {
        history[userId] = { records: [], lastSeenAt: at };
        markLastSeenDirty();
        return;
    }
    if (entry.lastSeenAt === at) return;
    entry.lastSeenAt = at;
    markLastSeenDirty();
}

export async function persistTrackedSet(next: Set<string> = trackedUsers): Promise<void> {
    await set(TRACKED_KEY, [...next]);
}

const listeners = new Set<() => void>();

export function notifyListeners(): void {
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

export async function recordAvatarSeen(userId: string, rec: AvatarRecord): Promise<void> {
    if (!storeHydrated) throw new Error("Avatar history store is not loaded");
    const entry = history[userId];
    const recs = entry?.records ?? [];
    const existing = recs.find(r => sameHash(r.hash, rec.hash));
    if (existing) {
        // An older observation moves a record down. A fresh observation moves
        // it up only when another hash is currently newest (A -> B -> A);
        // confirming the already-current hash must not rewrite its history date.
        if (rec.timestamp < existing.timestamp || (rec.timestamp > existing.timestamp && recs[0] !== existing)) {
            const i = recs.indexOf(existing);
            const patched: AvatarRecord = {
                ...existing,
                avatarId: rec.avatarId ?? existing.avatarId,
                timestamp: rec.timestamp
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
    const records = [...recs, rec].sort((a, b) => b.timestamp - a.timestamp);
    history[userId] = { records, lastSeenAt: entry?.lastSeenAt ?? 0 };
    markHistoryDirty();
    notifyListeners();
}

export async function removeRecord(userId: string, rec: AvatarRecord): Promise<boolean> {
    if (!storeHydrated) return false;
    const entry = history[userId];
    const live = entry?.records.find(r => r === rec || sameHash(r.hash, rec.hash));
    if (!entry || !live) return false;
    const next = entry.records.filter(r => r !== live);
    if (next.length) history[userId] = { records: next, lastSeenAt: entry.lastSeenAt };
    else delete history[userId];
    removeBlobForRecord(userId, live);
    markHistoryDirty();
    notifyListeners();
    return true;
}

/** Drops a user's whole history. */
export async function clearUserHistory(userId: string): Promise<void> {
    if (!storeHydrated) throw new Error("Avatar history store is not loaded");
    const entry = history[userId];
    if (!entry) return;
    delete history[userId];
    for (const rec of entry.records) removeBlobForRecord(userId, rec);
    notifyListeners();
    await persistHistory();
}

export async function resetAllHistory(): Promise<void> {
    if (!storeHydrated) throw new Error("Avatar history store is not loaded");
    invalidateStoreOperations();
    for (const [userId, entry] of Object.entries(history)) {
        for (const rec of entry.records) removeBlobForRecord(userId, rec);
    }
    for (const key of Object.keys(history)) delete history[key];
    trackedEpoch++;
    trackedUsers = new Set();
    const trackedPersist = enqueueTrackedMutation(async () => {
        await set(TRACKED_KEY, []);
    });
    notifyListeners();
    try {
        await Promise.all([trackedPersist, persistHistory()]);
    } catch (e) {
        throw e;
    }
}
