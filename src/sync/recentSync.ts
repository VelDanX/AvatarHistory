/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";
import { RestAPI, showToast, UserStore } from "@webpack/common";

import { settings } from "../settings";
import { fetchAvatarBlob, getHistory, sameHash } from "../store";
import { purgeInvalidRecords } from "./cdn";
import { clearSeenAvatars, getFoundCount, isSniffingEnabled, recordHash, sweepResourceTiming } from "./sniffer";

const log = new Logger("AvatarHistory");

const HASH_RE = /^(a_)?[0-9a-f]{32}$/i;
const AVATAR_ID_RE = /^\d{15,21}$/;

function selfId(): string | null {
    return UserStore.getCurrentUser()?.id ?? null;
}

function parseRecentList(body: unknown): Array<{ avatarId?: string; hash: string }> {
    const out: Array<{ avatarId?: string; hash: string }> = [];
    const hashes = new Set<string>();
    const add = (hash: string, avatarId?: string): void => {
        if (hashes.has(hash)) return;
        hashes.add(hash);
        out.push({ avatarId, hash });
    };

    const list: unknown[] | null = Array.isArray(body)
        ? body
        : body && typeof body === "object" && Array.isArray((body as { avatars?: unknown }).avatars)
            ? (body as { avatars: unknown[] }).avatars
            : null;

    if (list) {
        for (const entry of list) {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
            const obj = entry as Record<string, unknown>;
            const sh = obj.storage_hash;
            if (typeof sh === "string" && HASH_RE.test(sh)) {
                add(sh, typeof obj.id === "string" && AVATAR_ID_RE.test(obj.id) ? obj.id : undefined);
            }
        }
        return out;
    }

    const walk = (v: unknown): void => {
        if (!v || typeof v !== "object") return;
        if (Array.isArray(v)) {
            for (const item of v) walk(item);
            return;
        }
        const obj = v as Record<string, unknown>;
        const sh = obj.storage_hash;
        if (typeof sh === "string" && HASH_RE.test(sh)) {
            add(sh, typeof obj.id === "string" && AVATAR_ID_RE.test(obj.id) ? obj.id : undefined);
        }
        for (const child of Object.values(v)) walk(child);
    };
    walk(body);
    return out;
}

export async function pullRecentFromServer(): Promise<number> {
    const userId = selfId();
    if (!userId || !settings.store.trackSelf || !isSniffingEnabled()) return 0;
    const before = getFoundCount();
    try {
        const data: any = await RestAPI.get({ url: "/users/@me/avatars" });
        const body = data?.body ?? data;
        const recents = parseRecentList(body);
        const recs = getHistory(userId);

        // The newest archive entry is the current avatar. If it carries a
        // different hash than the live avatar (Discord serves the current
        // avatar under a canonical and a smaller spec hash) and the live one is
        // already recorded, the archived variant is just a twin of the current
        // avatar — don't add it as a second, visually identical entry.
        const liveHash = UserStore.getCurrentUser()?.avatar?.toLowerCase() ?? null;
        // The endpoint returns the current avatar first and older ones after it,
        // but carries no dates. Anchor the timestamps at the current avatar's
        // record (or a fresh "now" when it is not in history yet) and let each
        // older archive entry step strictly below it, so the current avatar
        // stays first instead of the last-probed archive entry landing on top.
        const currentHash = recents[0]?.hash;
        const currentRecord = currentHash
            ? recs.find(r => sameHash(r.hash, currentHash))
                ?? (liveHash ? recs.find(r => sameHash(r.hash, liveHash)) : undefined)
            : undefined;
        const anchor = currentRecord?.timestamp ?? Math.max(Date.now(), (recs[0]?.timestamp ?? 0) + 1);
        for (let i = 0; i < recents.length; i++) {
            const { hash, avatarId } = recents[i];
            if (i === 0 && liveHash && hash.toLowerCase() !== liveHash && recs.some(r => sameHash(r.hash, liveHash))) continue;
            await recordHash(userId, hash, avatarId, anchor - i);
        }
        for (const rec of recents) {
            const known = getHistory(userId).find(r => sameHash(r.hash, rec.hash));
            if (known && !known.hasBlob) void fetchAvatarBlob(userId, known);
        }
    } catch (e) {
        log.warn("Failed to pull recent avatars", e);
    }
    return getFoundCount() - before;
}

export async function syncRecentNow(): Promise<number> {
    const userId = selfId();
    if (!settings.store.trackSelf) {
        showToast({ text: "Self tracking is disabled", variant: "default" });
        return 0;
    }
    if (!isSniffingEnabled()) {
        showToast({ text: "Avatar tracking is disabled", variant: "default" });
        return 0;
    }
    showToast({ text: "Syncing recent avatars…", variant: "default" });
    sweepResourceTiming();
    const added = await pullRecentFromServer();
    const removed = userId ? await purgeInvalidRecords(userId, undefined, rec => clearSeenAvatars(userId, rec.hash)) : 0;
    const parts = [
        added > 0 ? `${added} new avatar(s)` : "",
        removed > 0 ? `${removed} invalid(s) removed` : "",
    ].filter(Boolean);
    showToast({
        text: `AvatarHistory: ${parts.length ? parts.join(", ") : "nothing new"}`,
        variant: added > 0 ? "success" : "default",
    });
    return added;
}
