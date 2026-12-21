/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { pickJson, saveJson } from "@api/Files";
import { log } from "@utils/Logger";

import {
    BLOB_BUDGET_BYTES,
    IMPORT_MAX_FILE_BYTES,
    IMPORT_MAX_RECORDS,
    IMPORT_MAX_USERS,
    IMPORT_MIN_TIMESTAMP_MS
} from "./config";
import {
    getHistory,
    getLastSeenAt,
    history,
    isStoreHydrated,
    notifyListeners,
    persistHistory
} from "./store";
import { AvatarRecord, EXPORT_VERSION, formatFromHash, sameHash } from "./types";

const VALID_FORMATS: ReadonlySet<string> = new Set(["png", "gif", "webp"]);
const IMPORT_HASH_RE = /^(a_)?[0-9a-f]{32}$/i;
// Snowflakes only: the key indexes `history` directly.
const IMPORT_USER_ID_RE = /^\d{15,21}$/;
const IMPORT_AVATAR_ID_RE = /^\d{15,21}$/;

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

/** Rebuilds the object from known fields only. */
function sanitizeRecord(v: unknown, now: number): AvatarRecord | null {
    if (!isValidRecord(v)) return null;
    const r = v as AvatarRecord;
    return {
        hash: r.hash.toLowerCase(),
        avatarId: typeof r.avatarId === "string" && IMPORT_AVATAR_ID_RE.test(r.avatarId) ? r.avatarId : undefined,
        timestamp: Math.min(r.timestamp, now),
        format: VALID_FORMATS.has(r.format) ? r.format : formatFromHash(r.hash),
        size: Math.min(r.size, BLOB_BUDGET_BYTES),
        hasBlob: false,
        width: 0,
        height: 0
    };
}

export function buildExportJson(): string {
    if (!isStoreHydrated()) throw new Error("Avatar history store is not loaded");
    const users: Record<string, AvatarRecord[]> = {};
    for (const [userId, entry] of Object.entries(history)) users[userId] = entry.records;
    // Keep the web plugin's export shape (version 1 with a flat user map and a
    // blobs map). Equicord-2 has no local image copies, so blobs stays empty.
    return JSON.stringify({
        version: EXPORT_VERSION,
        exportedAt: Date.now(),
        users,
        blobs: {}
    });
}

function pad2(value: number): string {
    return value < 10 ? `0${value}` : String(value);
}

export async function exportHistoryToFile(): Promise<boolean> {
    const date = new Date();
    const name = `avatar-history-${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}.json`;
    return saveJson(name, buildExportJson());
}

export async function parseImport(data: string): Promise<number> {
    if (!isStoreHydrated()) throw new Error("Avatar history store is not loaded");
    if (data.length > IMPORT_MAX_FILE_BYTES) throw new Error("Avatar history file is too large");
    const parsed = JSON.parse(data) as {
        version?: number;
        users?: Record<string, unknown>;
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

    const now = Date.now();
    let imported = 0;
    const snapshots = new Map<string, { records: AvatarRecord[]; lastSeenAt: number } | undefined>();
    try {
        for (const [userId, recs] of userEntries) {
            if (!IMPORT_USER_ID_RE.test(userId) || !Array.isArray(recs)) continue;
            const existing = getHistory(userId);
            const fresh: AvatarRecord[] = [];
            for (const rec of recs) {
                const clean = sanitizeRecord(rec, now);
                if (!clean) continue;
                if (existing.some(r => sameHash(r.hash, clean.hash)) || fresh.some(r => sameHash(r.hash, clean.hash))) continue;
                fresh.push(clean);
            }
            if (!fresh.length) continue;
            const previousEntry = history[userId];
            snapshots.set(userId, previousEntry ? {
                records: previousEntry.records.slice(),
                lastSeenAt: previousEntry.lastSeenAt
            } : undefined);
            // Keep the local lastSeenAt: imported records are historical and
            // must not look "confirmed" to the sweep.
            const records = [...existing, ...fresh].sort((a, b) => b.timestamp - a.timestamp);
            history[userId] = { records, lastSeenAt: getLastSeenAt(userId) };
            imported += fresh.length;
        }
        if (!imported) return 0;
        notifyListeners();
        await persistHistory();
        return imported;
    } catch (e) {
        // All-or-nothing: restore the pre-import in-memory state.
        for (const [userId, previous] of snapshots) {
            if (previous) history[userId] = previous;
            else delete history[userId];
        }
        notifyListeners();
        throw e;
    }
}

export async function importHistoryFromFile(): Promise<number | null> {
    const data = await pickJson();
    if (data === null) return null;
    try {
        return await parseImport(data);
    } catch (e) {
        log.warn("Importing avatar history failed", e);
        throw e;
    }
}
