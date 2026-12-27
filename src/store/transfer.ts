/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
    BLOB_BUDGET_BYTES,
    IMPORT_MAX_RECORDS,
    IMPORT_MAX_USERS,
    IMPORT_MIN_TIMESTAMP_MS
} from "../config";
import { getHistory, getLastSeenAt, history, isStoreHydrated, notifyListeners, persistHistory } from "./history";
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

function pad2(value: number): string {
    return value < 10 ? `0${value}` : String(value);
}

/** Exports history as a zip archive built natively by the host: the manifest
 *  carries records only, every stored blob is copied on disk by Rust. */
export async function exportHistoryToFile(): Promise<boolean> {
    if (!isStoreHydrated()) throw new Error("Avatar history store is not loaded");
    const host = (globalThis as any).equicord?.blobs;
    if (typeof host?.exportArchive !== "function") {
        throw new Error("Archive export is not available on this platform");
    }
    const users: Record<string, AvatarRecord[]> = {};
    for (const [userId, entry] of Object.entries(history)) users[userId] = entry.records;
    const manifest = JSON.stringify({ version: EXPORT_VERSION, exportedAt: Date.now(), users });
    const date = new Date();
    const name = `avatar-history-${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}.zip`;
    const result = await host.exportArchive(manifest, name);
    return Boolean(result?.saved);
}

/** Imports the manifest the host read from an archive. Blob files were already
 *  copied into blob storage by Rust; this merges records and their metadata. */
export async function importArchiveManifest(manifest: any): Promise<number> {
    if (!isStoreHydrated()) throw new Error("Avatar history store is not loaded");
    if (!manifest || typeof manifest !== "object" || manifest.version !== EXPORT_VERSION
        || !manifest.users || typeof manifest.users !== "object" || Array.isArray(manifest.users)) {
        throw new Error("Invalid avatar history file");
    }
    const userEntries = Object.entries(manifest.users);
    if (userEntries.length > IMPORT_MAX_USERS) throw new Error("Avatar history file has too many users");
    let totalRecords = 0;
    for (const [, recs] of userEntries) {
        if (Array.isArray(recs)) totalRecords += recs.length;
    }
    if (totalRecords > IMPORT_MAX_RECORDS) throw new Error("Avatar history file has too many records");

    const blobMeta = manifest.blobs && typeof manifest.blobs === "object" && !Array.isArray(manifest.blobs)
        ? manifest.blobs as Record<string, { size?: number; width?: number; height?: number }>
        : {};
    const now = Date.now();
    let imported = 0;
    let changed = false;
    for (const [userId, recs] of userEntries) {
        if (!IMPORT_USER_ID_RE.test(userId) || !Array.isArray(recs)) continue;
        const existing = getHistory(userId);
        const fresh: AvatarRecord[] = [];
        for (const raw of recs) {
            const clean = sanitizeRecord(raw, now);
            if (!clean) continue;
            if (existing.some(r => sameHash(r.hash, clean.hash)) || fresh.some(r => sameHash(r.hash, clean.hash))) continue;
            const meta = blobMeta[`${userId}:${clean.hash.toLowerCase()}`];
            if (meta) {
                const size = Math.min(Number(meta.size) || 0, BLOB_BUDGET_BYTES);
                clean.hasBlob = size > 0;
                clean.size = size;
                clean.width = Math.max(0, Number(meta.width) || 0);
                clean.height = Math.max(0, Number(meta.height) || 0);
            }
            fresh.push(clean);
        }
        // Repair local copies of records already present in history too:
        // re-importing an archive must be able to restore a missing blob.
        let repaired = false;
        const existingRepaired = existing.map(rec => {
            const meta = blobMeta[`${userId}:${rec.hash.toLowerCase()}`];
            if (!meta || rec.hasBlob) return rec;
            const size = Math.min(Number(meta.size) || 0, BLOB_BUDGET_BYTES);
            if (size <= 0) return rec;
            repaired = true;
            imported++;
            return {
                ...rec,
                hasBlob: true,
                size,
                width: Math.max(0, Number(meta.width) || 0),
                height: Math.max(0, Number(meta.height) || 0)
            };
        });
        if (!fresh.length && !repaired) continue;
        // Keep the local lastSeenAt: imported records are historical and must
        // not look "confirmed" to the sweep.
        const records = [...existingRepaired, ...fresh].sort((a, b) => b.timestamp - a.timestamp);
        history[userId] = { records, lastSeenAt: getLastSeenAt(userId) };
        imported += fresh.length;
        changed = true;
    }
    if (!changed) return 0;
    notifyListeners();
    await persistHistory();
    return imported;
}

export async function importHistoryFromFile(): Promise<number | null> {
    const host = (globalThis as any).equicord?.blobs;
    if (typeof host?.importArchive !== "function") {
        throw new Error("Archive import is not available on this platform");
    }
    const result = await host.importArchive();
    if (!result || result.cancelled) return null;
    return importArchiveManifest(result.manifest);
}
