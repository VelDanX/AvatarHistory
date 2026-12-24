/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { pickJson, saveJson } from "@api/Files";
import { log } from "@utils/Logger";

import { cacheBlobBytes, hasLocalBlob, readBlobDataUrl, removeBlobForRecord } from "./blobs";
import {
    BLOB_BUDGET_BYTES,
    IMPORT_MAX_FILE_BYTES,
    IMPORT_MAX_RECORDS,
    IMPORT_MAX_USERS,
    IMPORT_MIN_TIMESTAMP_MS
} from "../config";
import { parseImageDimensions } from "../sync/image";
import {
    getHistory,
    getLastSeenAt,
    history,
    isStoreHydrated,
    notifyListeners,
    persistHistory,
    updateRecord
} from "./history";
import { AvatarRecord, EXPORT_VERSION, formatFromHash, sameHash } from "./types";
import type { AvatarFormat, UserHistory } from "./types";

const VALID_FORMATS: ReadonlySet<string> = new Set(["png", "gif", "webp"]);
const IMPORT_HASH_RE = /^(a_)?[0-9a-f]{32}$/i;
// Snowflakes only: the key indexes `history` directly.
const IMPORT_USER_ID_RE = /^\d{15,21}$/;
const IMPORT_AVATAR_ID_RE = /^\d{15,21}$/;
const IMPORT_BLOB_RE = /^data:image\/(png|gif|webp);base64,/i;
const MAX_IMPORT_DATA_URL_CHARS = Math.ceil(BLOB_BUDGET_BYTES * 4 / 3) + 2_048;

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

interface DecodedBlob {
    bytes: Uint8Array;
    format: AvatarFormat;
    width: number;
    height: number;
}

function decodeDataUrl(dataUrl: string): DecodedBlob | null {
    if (!IMPORT_BLOB_RE.test(dataUrl) || dataUrl.length > MAX_IMPORT_DATA_URL_CHARS) return null;
    const match = /^data:image\/(png|gif|webp);base64,([a-z0-9+/=\s]+)$/i.exec(dataUrl);
    if (!match) return null;
    try {
        const binary = atob(match[2].replace(/\s+/g, ""));
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        if (!bytes.length || bytes.length > BLOB_BUDGET_BYTES) return null;
        const format = match[1].toLowerCase() as AvatarFormat;
        const dims = parseImageDimensions(bytes, format);
        if (!dims) return null;
        return { bytes, format, width: dims.width, height: dims.height };
    } catch {
        return null;
    }
}

export function buildExportJson(): string {
    if (!isStoreHydrated()) throw new Error("Avatar history store is not loaded");
    const users: Record<string, AvatarRecord[]> = {};
    for (const [userId, entry] of Object.entries(history)) users[userId] = entry.records;
    const blobs: Record<string, string> = {};
    for (const [userId, recs] of Object.entries(users)) {
        for (const rec of recs) {
            if (!rec.hasBlob) continue;
            const dataUrl = readBlobDataUrl(userId, rec);
            if (dataUrl) blobs[`${userId}:${rec.hash}`] = dataUrl;
        }
    }
    return JSON.stringify({
        version: EXPORT_VERSION,
        exportedAt: Date.now(),
        users,
        blobs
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

function snapshotUser(userId: string, snapshots: Map<string, UserHistory | undefined>): void {
    if (snapshots.has(userId)) return;
    const previous = history[userId];
    snapshots.set(userId, previous ? {
        records: previous.records.slice(),
        lastSeenAt: previous.lastSeenAt
    } : undefined);
}

export async function parseImport(data: string): Promise<number> {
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
    const blobData = new Map<string, DecodedBlob | null>();
    let blobEntries = 0;
    for (const [key, value] of Object.entries(blobs)) {
        if (++blobEntries > IMPORT_MAX_RECORDS) throw new Error("Avatar history file has too many embedded images");
        if (typeof value !== "string") continue;
        const separator = key.indexOf(":");
        if (separator <= 0) continue;
        blobData.set(`${key.slice(0, separator)}:${key.slice(separator + 1).toLowerCase()}`, decodeDataUrl(value));
    }

    const now = Date.now();
    let imported = 0;
    let changed = false;
    const snapshots = new Map<string, UserHistory | undefined>();
    const addedBlobs: Array<{ userId: string; rec: AvatarRecord; }> = [];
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

            // Repair local copies of records already present in history too:
            // re-importing an export must be able to restore a missing blob.
            for (const rec of existing) {
                if (hasLocalBlob(userId, rec)) continue;
                const decoded = blobData.get(`${userId}:${rec.hash.toLowerCase()}`);
                if (!decoded) continue;
                snapshotUser(userId, snapshots);
                if (cacheBlobBytes(userId, rec, decoded.bytes, decoded.format)) {
                    updateRecord(userId, rec, {
                        width: decoded.width,
                        height: decoded.height,
                        format: decoded.format,
                        size: decoded.bytes.length
                    });
                    addedBlobs.push({ userId, rec });
                    imported++;
                    changed = true;
                }
            }

            if (!fresh.length) continue;
            snapshotUser(userId, snapshots);
            // Keep the local lastSeenAt: imported records are historical and
            // must not look "confirmed" to the sweep.
            const records = [...existing, ...fresh].sort((a, b) => b.timestamp - a.timestamp);
            history[userId] = { records, lastSeenAt: getLastSeenAt(userId) };
            imported += fresh.length;
            changed = true;
            for (const rec of fresh) {
                const decoded = blobData.get(`${userId}:${rec.hash.toLowerCase()}`);
                if (!decoded) continue;
                if (cacheBlobBytes(userId, rec, decoded.bytes, decoded.format)) {
                    updateRecord(userId, rec, {
                        width: decoded.width,
                        height: decoded.height,
                        format: decoded.format,
                        size: decoded.bytes.length
                    });
                    addedBlobs.push({ userId, rec });
                } else {
                    updateRecord(userId, rec, { size: decoded.bytes.length });
                }
            }
        }
        if (!changed) return 0;
        notifyListeners();
        await persistHistory();
        return imported;
    } catch (e) {
        // All-or-nothing: restore the pre-import in-memory state.
        for (const [userId, previous] of snapshots) {
            if (previous) history[userId] = previous;
            else delete history[userId];
        }
        for (const { userId, rec } of addedBlobs) removeBlobForRecord(userId, rec);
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
