/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { AvatarFormat, AvatarRecord } from "./types";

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

/** URL used by Phoenix's image nodes. */
export function avatarUrlForRecord(userId: string, rec: AvatarRecord, size: number): string {
    return buildAvatarUrl(userId, rec.hash, rec.format, size, rec.avatarId);
}
