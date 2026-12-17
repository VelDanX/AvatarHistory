/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { monotonicNow } from "../compat";

/**
 * Short-lived ledger of CDN requests this plugin made itself.
 *
 * The sniffer reads `performance.getEntriesByType("resource")` and cannot tell
 * who initiated an entry. Without this ledger, opening a profile/lightbox or
 * probing a dead hash produced a resource entry that looked exactly like the
 * user's live avatar being rendered — which could promote an old history entry
 * back to the top and refresh its `lastSeenAt`.
 *
 * Each request is recorded separately: the same URL can be loaded by both the
 * visible <img> and a blob download, producing two resource entries. Only the
 * matching number of sweep entries is consumed, so a genuine Discord request of
 * the same URL later in the sweep is still observed.
 *
 * Matching is anchored to the resource entry's own `startTime`, not to when the
 * sweep happens to run. A background tab throttles timers (and a frozen tab may
 * delay the sweep by minutes), while a blob download can take up to
 * `BLOB_FETCH_TIMEOUT_MS`; a wall-clock TTL shorter than that used to expire
 * before the sweep saw the entry. The retention below is only for pruning stale
 * marks that never produced an entry.
 */
const OWN_REQUEST_RETENTION_MS = 5 * 60_000;
/** The visible <img> is marked in a layout effect, slightly after its request. */
const OWN_REQUEST_START_BEFORE_MS = 1_000;
/** Requests start immediately after being marked; allow slack for queued work. */
const OWN_REQUEST_START_AFTER_MS = 10_000;
const OWN_REQUEST_URL_LIMIT = 5_000;
const OWN_REQUEST_ENTRY_LIMIT = 10_000;

const ownRequests = new Map<string, number[]>();
let ownRequestCount = 0;

function prune(now: number): void {
    // Map order is last-mark time (mark re-inserts), so once the newest entry of
    // a URL is still fresh, every later URL is fresh too.
    for (const [url, times] of ownRequests) {
        const last = times[times.length - 1];
        if (last != null && now - last <= OWN_REQUEST_RETENTION_MS) break;
        ownRequestCount -= times.length;
        ownRequests.delete(url);
    }
}

function markPruneUrl(url: string, now: number): number[] {
    const times = ownRequests.get(url);
    if (!times) return [];
    const fresh = times.filter(at => now - at <= OWN_REQUEST_RETENTION_MS);
    ownRequestCount -= times.length - fresh.length;
    if (fresh.length) ownRequests.set(url, fresh);
    else ownRequests.delete(url);
    return fresh;
}

export function markOwnRequest(url: string | undefined): void {
    if (!url) return;
    const now = monotonicNow();
    prune(now);
    const times = markPruneUrl(url, now);
    times.push(now);
    // Refresh Map order so the entry cap drops the least recently used URL.
    ownRequests.delete(url);
    ownRequests.set(url, times);
    ownRequestCount++;
    while (ownRequests.size > OWN_REQUEST_URL_LIMIT || ownRequestCount > OWN_REQUEST_ENTRY_LIMIT) {
        const oldest = ownRequests.keys().next().value;
        if (oldest == null) break;
        const dropped = ownRequests.get(oldest);
        ownRequestCount -= dropped?.length ?? 0;
        ownRequests.delete(oldest);
    }
}

/** Returns true once for each recent request of `url` made by this plugin. */
export function consumeOwnRequest(url: string, entryStartTime?: number): boolean {
    const now = monotonicNow();
    const times = markPruneUrl(url, now);
    if (!times.length) return false;
    let index = 0;
    if (entryStartTime != null && Number.isFinite(entryStartTime)) {
        index = times.findIndex(at =>
            entryStartTime >= at - OWN_REQUEST_START_BEFORE_MS
            && entryStartTime <= at + OWN_REQUEST_START_AFTER_MS
        );
        if (index === -1) return false;
    }
    times.splice(index, 1);
    ownRequestCount--;
    if (times.length) ownRequests.set(url, times);
    else ownRequests.delete(url);
    return true;
}
