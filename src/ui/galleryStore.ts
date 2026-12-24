/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { history } from "../store";
import type { AvatarRecord } from "../store";

export const gallerySelected = new Set<string>();
let galleryPage = 0;
export function getGalleryPage(): number { return galleryPage; }
export const GALLERY_PAGE_SIZE = 36;
export const GALLERY_TILE_SLOT = 60;
export const GALLERY_TILE_SIZE = 56;
export const GALLERY_BRAND = "#5865f2";


export interface GalleryEntry {
    key: string;
    userId: string;
    rec: AvatarRecord;
}

export function galleryRecordKey(userId: string, rec: AvatarRecord): string {
    return `${userId}:${rec.hash.toLowerCase()}`;
}

export function galleryEntries(): GalleryEntry[] {
    const entries: GalleryEntry[] = [];
    for (const [userId, entry] of Object.entries(history)) {
        for (const rec of entry.records) {
            entries.push({ key: galleryRecordKey(userId, rec), userId, rec });
        }
    }
    return entries.sort((a, b) => b.rec.timestamp - a.rec.timestamp);
}


export function setGalleryPage(next: number): void {
    galleryPage = next;
}
