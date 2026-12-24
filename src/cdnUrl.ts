/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { AvatarFormat, AvatarRecord } from "./store/types";

/** Formats to probe for a record whose preferred format is `format`, best first. */
export function avatarFormatsFor(format: AvatarFormat): AvatarFormat[] {
    return format === "gif"
        ? ["gif", "webp", "png"]
        : format === "webp"
            ? ["webp", "png", "gif"]
            : ["png", "webp", "gif"];
}

/** Builds a Discord CDN URL for an avatar, optionally an archived one
 *  (`/avatars/:userId/archived/:avatarId/` vs plain `/avatars/:userId/`). */
export function buildAvatarUrl(
    userId: string,
    hash: string,
    format: AvatarFormat,
    size: number,
    avatarId?: string
): string {
    const ext = format === "gif" ? "gif" : format === "webp" ? "webp" : "png";
    if (avatarId) {
        return `https://cdn.discordapp.com/avatars/${userId}/archived/${avatarId}/${hash}.${ext}?size=${size}`;
    }
    return `https://cdn.discordapp.com/avatars/${userId}/${hash}.${ext}?size=${size}`;
}

/** Ordered candidates for one record: per path (archived first when the record
 *  carries an avatarId), for each size in the caller's preference order. */
export function buildAvatarUrlFallbacks(
    userId: string,
    hash: string,
    format: AvatarFormat,
    avatarId: string | undefined,
    sizes: number[]
): string[] {
    const paths: Array<string | undefined> = avatarId ? [avatarId, undefined] : [undefined];
    return paths.flatMap(id => sizes.map(size => buildAvatarUrl(userId, hash, format, size, id)));
}

/** Largest `size` Discord serves for a user avatar. */
export const CDN_SIZE_MAX = 1024;
const CDN_SIZE_BUCKETS = [16, 32, 64, 128, 256, 512, 1024];

/** Smallest CDN bucket that holds `native` px. */
export function cdnSizeFor(native: number): number {
    if (!Number.isFinite(native) || native <= 0) return CDN_SIZE_MAX;
    for (const size of CDN_SIZE_BUCKETS) if (size >= native) return size;
    return CDN_SIZE_MAX;
}

/** Caps the preferred size at the record's measured resolution. */
export function sizesCappedToNative(sizes: number[], native: number): number[] {
    if (!Number.isFinite(native) || native <= 0) return sizes;
    const best = Math.min(sizes[0], cdnSizeFor(native));
    return best === sizes[0] ? sizes : [best, ...sizes.filter(size => size !== best)];
}

function nativeSizeOf(rec: AvatarRecord): number {
    return Math.max(rec.width || 0, rec.height || 0);
}

export function recordCdnSize(rec: AvatarRecord, target: number): number {
    return sizesCappedToNative([target], nativeSizeOf(rec))[0];
}

/** URL used by Phoenix's image nodes. */
export function avatarUrlForRecord(userId: string, rec: AvatarRecord, size: number): string {
    return buildAvatarUrl(userId, rec.hash, rec.format, size, rec.avatarId);
}
