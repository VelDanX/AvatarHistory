/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { get, set } from "@api/DataStore";
import { Logger } from "@utils/Logger";

import { BLOB_BUDGET_BYTES } from "../config";
import { blobToDataUrl, measureIfNeeded } from "./blobs";
import { getHistory, getLastSeenAt, history, notifyListeners, persistHistory, updateRecord } from "./history";
import { AvatarRecord, blobKeyFor, sameHash } from "./types";

const log = new Logger("AvatarHistory");

/** On-disk export format version. Bumped independently of HISTORY_VERSION: the
 *  file keeps the flat `Record<userId, AvatarRecord[]>` shape so older builds can
 *  read it, and carries no local bookkeeping. */
export const EXPORT_VERSION = 1;

export async function exportHistory(): Promise<Blob> {
    const users: Record<string, AvatarRecord[]> = {};
    for (const [userId, entry] of Object.entries(history)) users[userId] = entry.records;

    const payload: {
        version: number;
        exportedAt: number;
        users: Record<string, AvatarRecord[]>;
        blobs: Record<string, string>;
    } = { version: EXPORT_VERSION, exportedAt: Date.now(), users, blobs: {} };

    for (const [userId, recs] of Object.entries(users)) {
        for (const rec of recs) {
            if (!rec.hasBlob) continue;
            const blob = await get<Blob>(blobKeyFor(userId, rec.hash));
            if (blob) payload.blobs[`${userId}:${rec.hash}`] = await blobToDataUrl(blob);
        }
    }
    return new Blob([JSON.stringify(payload)], { type: "application/json" });
}

const IMPORT_HASH_RE = /^(a_)?[0-9a-f]{32}$/i;
// Snowflakes only: the key indexes `history` directly, so "__proto__" and
// friends must never get that far.
const IMPORT_USER_ID_RE = /^\d{15,21}$/;
const VALID_FORMATS: ReadonlySet<string> = new Set(["png", "gif", "webp"]);

function isNonNegativeFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isValidRecord(v: unknown): v is AvatarRecord {
    if (!v || typeof v !== "object") return false;
    const r = v as Partial<AvatarRecord>;
    return typeof r.hash === "string" && IMPORT_HASH_RE.test(r.hash)
        && typeof r.timestamp === "number" && Number.isFinite(r.timestamp) && r.timestamp > 0
        && typeof r.format === "string" && VALID_FORMATS.has(r.format)
        && isNonNegativeFiniteNumber(r.size)
        && typeof r.hasBlob === "boolean"
        && isNonNegativeFiniteNumber(r.width)
        && isNonNegativeFiniteNumber(r.height);
}

export async function parseImport(data: string): Promise<number> {
    const parsed = JSON.parse(data) as {
        version?: number;
        users?: Record<string, unknown>;
        blobs?: Record<string, string>;
    };
    if (parsed.version !== EXPORT_VERSION || !parsed.users) throw new Error("Invalid avatar history file");

    let imported = 0;
    for (const [userId, recs] of Object.entries(parsed.users)) {
        if (!IMPORT_USER_ID_RE.test(userId) || !Array.isArray(recs)) continue;
        const existing = getHistory(userId);
        const fresh: AvatarRecord[] = [];
        for (const rec of recs) {
            if (!isValidRecord(rec)) continue;
            if (existing.some(r => sameHash(r.hash, rec.hash)) || fresh.some(r => sameHash(r.hash, rec.hash))) continue;
            rec.hasBlob = false;
            fresh.push(rec);
        }
        if (!fresh.length) continue;
        // Keep the local lastSeenAt: imported records are historical and carry no
        // observation time, so they must not look "confirmed" to the sweep.
        const records = [...existing, ...fresh].sort((a, b) => b.timestamp - a.timestamp);
        history[userId] = { records, lastSeenAt: getLastSeenAt(userId) };
        imported += fresh.length;
        for (const rec of fresh) {
            const dataUrl = parsed.blobs?.[`${userId}:${rec.hash}`];
            if (!dataUrl) continue;
            try {
                const blob = await (await fetch(dataUrl)).blob();
                if (blob.size <= BLOB_BUDGET_BYTES) {
                    await set(blobKeyFor(userId, rec.hash), blob);
                    measureIfNeeded(userId, rec, blob);
                    updateRecord(userId, rec, { hasBlob: true, size: blob.size });
                }
            } catch (e) {
                log.debug("parseImport blob decode failed", userId, rec.hash, e);
            }
        }
    }
    await persistHistory();
    notifyListeners();
    return imported;
}
