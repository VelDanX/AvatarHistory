/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export const HISTORY_KEY = "vc-avh-history";
export const TRACKED_KEY = "vc-avh-tracked";

export const HISTORY_VERSION = 2;
export const EXPORT_VERSION = 1;

export type AvatarFormat = "png" | "gif" | "webp";

export interface AvatarRecord {
    hash: string;
    avatarId?: string;
    timestamp: number;
    format: AvatarFormat;
    size: number;
    /** Equicord-2 keeps metadata only; the field stays for export compatibility. */
    hasBlob: boolean;
    width: number;
    height: number;
}

export interface UserHistory {
    /** Avatars, newest first. Always replaced wholesale, never mutated. */
    records: AvatarRecord[];
    /**
     * Epoch ms of the last moment we confirmed this user's *current* avatar hash
     * ourselves. 0 = never confirmed, and those users sort first in the sweep.
     */
    lastSeenAt: number;
}

export type AvatarHistory = Record<string, UserHistory>;

export interface StoredHistory {
    version: number;
    users: AvatarHistory;
}

/** Hash equality, case-insensitive. */
export const sameHash = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export function formatFromHash(hash: string): AvatarFormat {
    return hash.toLowerCase().startsWith("a_") ? "gif" : "png";
}

/** Fresh record for a live `user.avatar` hash. */
export function buildAvatarRecord(avatar: string, avatarId?: string): AvatarRecord {
    const hash = avatar.toLowerCase();
    return {
        hash,
        ...(avatarId ? { avatarId } : {}),
        timestamp: Date.now(),
        format: formatFromHash(hash),
        size: 0,
        hasBlob: false,
        width: 0,
        height: 0,
    };
}
