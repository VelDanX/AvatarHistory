/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";

import { avatarFormatsFor } from "../cdnUrl";
import { canObserveResourceTiming, canUseDomSniffer, hasDomSnapshot, requestFrame } from "../compat";
import {
    CDN_AVATAR_MARKER,
    RESOURCE_SWEEP_INTERVAL_MS,
    RESOURCE_TIMING_BUFFER_LIMIT,
    SEEN_LIMIT
} from "../config";
import { AvatarRecord, fetchAvatarBlob, getHistory, getStoreGeneration, recordAvatarSeen, sameHash, setLastSeen, updateRecord } from "../store";
import { checkCdnFormat } from "./cdn";
import { consumeOwnRequest } from "./ownRequests";

const log = new Logger("AvatarHistory");

const CDN_AVATAR_RE = /\/avatars\/(\d+)\/(?:archived\/(\d+)\/)?(a_)?([0-9a-f]{32})\.(?:png|gif|webp|jpe?g)/i;
const BG_URL_RE = /url\(\s*['"]?([^'")]+)['"]?\s*\)/g;
/** The plugin's own UI. Images inside it must never be treated as passive
 *  observations of a user's live avatar. The gallery shows old records, so
 *  without this its thumbnails would be re-recorded as if currently worn. */
const OWN_UI_SELECTOR = ".vc-avh-profile-section, .vc-avh-lightbox-backdrop, .vc-avh-gallery-backdrop, .vc-avh-tab, .vc-avh-tracked-overview, [data-avh-internal]";

let observer: MutationObserver | null = null;
let sweepTimer: number | null = null;
let resourceBufferHandler: (() => void) | null = null;
let waitReady: Promise<boolean> | null = null;
let enabled: () => boolean = () => false;
let shouldTrackUser: (userId: string) => boolean = () => false;
let found = 0;
let storeWasReady = false;
const seen = new Set<string>();
/** Last live hash observed per user, so A → B → A is noticed again. */
const liveSeen = new Map<string, string>();
/** In-flight live observations: concurrent renders of the same unseen hash. */
const pendingLive = new Set<string>();
let lastResourceIndex = 0;

// Remembers the last src/srcset/style signature per element so the sweep can
// skip elements whose sources did not change since the previous pass.
let lastScannedSignature = new WeakMap<HTMLElement, string>();

function manageSeenLimit(): void {
    if (seen.size < SEEN_LIMIT) return;
    const excess = seen.size - SEEN_LIMIT;
    let dropped = 0;
    for (const key of seen) {
        if (dropped >= excess) break;
        seen.delete(key);
        dropped++;
    }
}

function makeRecord(raw: string, avatarId?: string, timestamp = Date.now()): AvatarRecord | null {
    const match = raw.match(/^(a_)?([0-9a-f]{32})$/i);
    if (!match) return null;
    const animated = Boolean(match[1]);
    return {
        hash: (animated ? "a_" : "") + match[2].toLowerCase(),
        avatarId,
        timestamp,
        format: animated ? "gif" : "png",
        size: 0,
        hasBlob: false,
        width: 0,
        height: 0,
    };
}

/** Sniffer callbacks are DOM/resource observers with no caller to await them. */
function recordHashQuietly(userId: string, hash: string, avatarId?: string): void {
    void recordHash(userId, hash, avatarId)
        .catch(e => log.warn(`Sniffer: failed to record ${userId}/${hash}`, e));
}

export async function recordHash(userId: string, hash: string, avatarId?: string, timestamp?: number): Promise<void> {
    if (!enabled()) return;
    const generation = getStoreGeneration();
    if (!storeWasReady) {
        if (waitReady && !await waitReady) return;
        if (generation !== getStoreGeneration()) return;
        storeWasReady = true;
        if (!enabled()) return;
    }
    if (!shouldTrackUser(userId)) return;
    const rec = makeRecord(hash, avatarId, timestamp);
    if (!rec) return;
    // Archived observations are deduped by avatarId; live observations are
    // tracked as "current live hash" so repeated renders stay quiet while
    // A → B → A returns are still confirmed.
    const evidenceKey = avatarId ? `${userId}:${rec.hash}:archived:${avatarId}` : null;
    if (evidenceKey) {
        if (seen.has(evidenceKey)) return;
        seen.add(evidenceKey);
        manageSeenLimit();
    } else if (liveSeen.get(userId) === rec.hash) {
        return;
    }
    const releaseEvidence = () => {
        if (evidenceKey) seen.delete(evidenceKey);
    };
    try {
        const known = getHistory(userId).find(r => sameHash(r.hash, rec.hash));
        if (known) {
            const newest = getHistory(userId)[0];
            if (!avatarId && newest && !sameHash(newest.hash, known.hash)) {
                // A live render can observe A → B → A even when all hashes are
                // already known. Refresh only in that case; ordinary repeated
                // renders of the current avatar keep their original history date.
                await recordAvatarSeen(userId, rec);
                if (generation !== getStoreGeneration() || !enabled()) return;
            }
            if (avatarId && known.avatarId !== avatarId) {
                updateRecord(userId, known, { avatarId });
            }
            // Repair: the avatar is on screen now, so this is the last chance to
            // keep a copy before the hash is gone.
            const current = getHistory(userId).find(r => sameHash(r.hash, known.hash)) ?? known;
            if (!current.hasBlob) void fetchAvatarBlob(userId, current);
            // A hit without an avatarId is the live avatar → a confirmation; an
            // `archived/<id>/` hit says nothing about the user's current one.
            if (!avatarId) {
                setLastSeen(userId);
                liveSeen.set(userId, rec.hash);
            }
            return;
        }
        const pendingKey = avatarId ? null : `${userId}:${rec.hash}`;
        if (pendingKey) {
            if (liveSeen.get(userId) === rec.hash || pendingLive.has(pendingKey)) return;
            pendingLive.add(pendingKey);
        }
        const clearPending = () => {
            if (pendingKey) pendingLive.delete(pendingKey);
        };
        const formats = avatarFormatsFor(rec.format);
        const exists = await checkCdnFormat(userId, rec.hash, formats, avatarId);
        if (generation !== getStoreGeneration() || !enabled()) {
            // Nothing was recorded: let a later lifecycle retry this avatar.
            releaseEvidence();
            clearPending();
            return;
        }
        if (getHistory(userId).some(r => sameHash(r.hash, rec.hash))) {
            // A concurrent observation won the race while we were probing.
            clearPending();
            return;
        }
        if (exists === false) {
            log.info(`Skipped avatar ${rec.hash}: not a valid CDN image for ${userId}`);
            // Keep the key on purpose: the probe itself leaves a resource-timing
            // entry behind, and letting the sweep retry a confirmed-missing hash
            // would re-probe it once every RESOURCE_SWEEP_INTERVAL_MS forever.
            if (!avatarId) liveSeen.set(userId, rec.hash);
            clearPending();
            return;
        }
        if (typeof exists === "string") rec.format = exists;
        // exists === null: record optimistically, purge cleans up if it really
        // does not exist.
        await recordAvatarSeen(userId, rec);
        clearPending();
        if (generation !== getStoreGeneration() || !enabled()) return;
        if (!avatarId) liveSeen.set(userId, rec.hash);
        // Keep a local copy right away: a record without a blob is only a CDN link,
        // and Discord drops those hashes eventually.
        void fetchAvatarBlob(userId, rec);
        if (!avatarId) setLastSeen(userId);
        found++;
        log.info(`Synced avatar ${rec.hash} from Discord for ${userId}`);
    } catch (e) {
        // A failed write/probe did not establish evidence; allow a retry.
        releaseEvidence();
        if (!avatarId) pendingLive.delete(`${userId}:${rec.hash}`);
        throw e;
    }
}

function scanSources(el: HTMLElement, scan: (url: string | undefined) => void): void {
    if (el.tagName === "IMG") {
        const img = el as HTMLImageElement;
        scan(img.currentSrc || img.src);
        if (img.srcset) for (const part of img.srcset.split(",")) scan(part.trim().split(/\s+/)[0]);
    }
    const styleAttr = el.getAttribute("style");
    if (styleAttr?.includes("url(")) for (const m of styleAttr.matchAll(BG_URL_RE)) scan(m[1]);
}

/** Cheap pre-filter: skip URLs that cannot possibly be a Discord avatar CDN link. */
function maybeAvatarUrl(url: string | undefined): boolean {
    return !!url && url.includes(CDN_AVATAR_MARKER);
}

function isOwnUiElement(el: Element): boolean {
    return el.closest(OWN_UI_SELECTOR) != null;
}

function handleNode(node: Node): void {
    if (!(node instanceof Element) || isOwnUiElement(node)) return;
    const scan = (url: string | undefined): void => {
        if (!maybeAvatarUrl(url)) return;
        const m = url!.match(CDN_AVATAR_RE);
        if (m) recordHashQuietly(m[1], (m[3] ?? "") + m[4], m[2]);
    };
    scanSources(node as HTMLElement, scan);
    // Background-image avatars can sit on any descendant, not only on the
    // added root itself or on <img> elements.
    for (const el of node.querySelectorAll<HTMLElement>("img, [style*='url(']")) {
        if (isOwnUiElement(el)) continue;
        scanSources(el, scan);
    }
}

const pendingNodes = new Set<Node>();
let observerScheduled = false;

function scheduleHandle(node: Node): void {
    pendingNodes.add(node);
    if (observerScheduled) return;
    observerScheduled = true;
    requestFrame(() => {
        observerScheduled = false;
        const nodes = [...pendingNodes];
        pendingNodes.clear();
        for (const n of nodes) handleNode(n);
    });
}

function installObserver(): boolean {
    if (observer) return true;
    if (!canUseDomSniffer() || !document.body) return false;
    observer = new MutationObserver(muts => {
        for (const mut of muts) {
            if (mut.type === "attributes") {
                // Inline styles churn constantly and handleNode walks the subtree's
                // <img> list, so require a background url( first. src/srcset stay
                // unfiltered.
                if (mut.attributeName === "style") {
                    // `mut.target` is typed as Node; an attribute mutation is
                    // always on an element.
                    const style = (mut.target as Element).getAttribute("style");
                    if (!style?.includes("url(")) continue;
                }
                scheduleHandle(mut.target);
                continue;
            }
            for (const node of mut.addedNodes) scheduleHandle(node);
        }
    });
    // Inline `style` mutations fire constantly across Discord's UI (dragging,
    // virtual lists, animations) and are not a useful avatar signal by
    // themselves; background-image avatars are still caught on childList
    // mutations (handleNode scans `[style*='url(']`) and by the periodic DOM
    // sweep. Removing style from the attribute filter cuts observer overhead.
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["src", "srcset"] });
    return true;
}

function resourceEntryCount(): number {
    return canObserveResourceTiming() ? performance.getEntriesByType("resource").length : 0;
}

export function sweepResourceTiming(): void {
    if (canObserveResourceTiming()) {
        const entries = performance.getEntriesByType("resource");
        if (lastResourceIndex > entries.length) lastResourceIndex = 0;
        for (let i = lastResourceIndex; i < entries.length; i++) {
            const entry = entries[i];
            const { name } = entry;
            if (!name.includes(CDN_AVATAR_MARKER)) continue;
            // The plugin's own probe/thumbnail requests are not live observations.
            if (consumeOwnRequest(name, entry.startTime)) continue;
            const m = name.match(CDN_AVATAR_RE);
            if (m) recordHashQuietly(m[1], (m[3] ?? "") + m[4], m[2]);
        }
        lastResourceIndex = entries.length;
    }

    if (!hasDomSnapshot()) return;
    const scan = (url: string | undefined): void => {
        if (!maybeAvatarUrl(url)) return;
        const m = url!.match(CDN_AVATAR_RE);
        if (m) recordHashQuietly(m[1], (m[3] ?? "") + m[4], m[2]);
    };
    for (const el of document.querySelectorAll<HTMLElement>("img, [style*='url(']")) {
        if (isOwnUiElement(el)) continue;
        // Skip elements whose sources we already scanned in a previous sweep.
        let sig: string;
        if (el.tagName === "IMG") {
            const img = el as HTMLImageElement;
            sig = `${img.currentSrc || img.src}|${img.srcset ?? ""}|${el.getAttribute("style") ?? ""}`;
        } else {
            sig = el.getAttribute("style") ?? "";
        }
        if (lastScannedSignature.get(el) === sig) continue;
        lastScannedSignature.set(el, sig);
        scanSources(el, scan);
    }
}

export function startRecentSync(isEnabled: () => boolean, ready: Promise<boolean>, isTrackedUser: (userId: string) => boolean): void {
    enabled = isEnabled;
    shouldTrackUser = isTrackedUser;
    waitReady = ready;
    if (observer) return;
    // A restart gets a fresh DOM signature cache; otherwise unchanged avatars
    // already on screen would never be rescanned after the previous stop.
    lastScannedSignature = new WeakMap();
    if (installObserver()) {
        log.info("Recent-avatar sync active");
    } else {
        log.info("DOM sniffer unavailable in this host; passive DOM sync disabled");
    }
    if (canObserveResourceTiming() || hasDomSnapshot()) {
        if (canObserveResourceTiming()) {
            // Chrome stops recording resource entries once the buffer is full;
            // raise it and drain it on overflow instead of going blind.
            try {
                performance.setResourceTimingBufferSize(RESOURCE_TIMING_BUFFER_LIMIT);
            } catch { }
            resourceBufferHandler = () => {
                sweepResourceTiming();
                try {
                    performance.clearResourceTimings();
                } catch { }
                lastResourceIndex = 0;
            };
            try {
                performance.addEventListener("resourcetimingbufferfull", resourceBufferHandler);
            } catch { }
        }
        sweepTimer = setInterval(sweepResourceTiming, RESOURCE_SWEEP_INTERVAL_MS) as unknown as number;
        sweepResourceTiming();
    }
}

export function stopRecentSync(): void {
    observer?.disconnect();
    observer = null;
    if (sweepTimer != null) {
        clearInterval(sweepTimer);
        sweepTimer = null;
    }
    if (resourceBufferHandler && canObserveResourceTiming()) {
        try {
            performance.removeEventListener("resourcetimingbufferfull", resourceBufferHandler);
        } catch { }
    }
    resourceBufferHandler = null;
    enabled = () => false;
    shouldTrackUser = () => false;
    waitReady = null;
    storeWasReady = false;
    seen.clear();
    liveSeen.clear();
    pendingLive.clear();
    pendingNodes.clear();
    // Do not replay the whole resource buffer on the next start: it contains
    // requests made by this plugin (and by Discord) before the restart, some
    // of which are no longer in the own-request ledger. The fresh DOM scan on
    // start covers what is still on screen.
    lastResourceIndex = resourceEntryCount();
    lastScannedSignature = new WeakMap();
}

/** Forgets which user+hash pairs were already handled, so a history reset or an
 *  explicit deletion lets avatars still on screen be recorded again without a
 *  restart. With `hash`, only that record is forgotten. */
export function clearSeenAvatars(userId?: string, hash?: string): void {
    if (userId == null) {
        seen.clear();
        liveSeen.clear();
        return;
    }
    if (hash) {
        const lower = hash.toLowerCase();
        if (liveSeen.get(userId) === lower) liveSeen.delete(userId);
        const hashPrefix = `${userId}:${lower}:`;
        for (const seenKey of seen.keys()) {
            if (seenKey.startsWith(hashPrefix)) seen.delete(seenKey);
        }
        return;
    }
    liveSeen.delete(userId);
    const prefix = `${userId}:`;
    for (const seenKey of seen.keys()) {
        if (seenKey.startsWith(prefix)) seen.delete(seenKey);
    }
}

export function isSniffingEnabled(): boolean {
    return enabled();
}

/** How many avatars `recordHash` found this session (for "added" counts). */
export function getFoundCount(): number {
    return found;
}
