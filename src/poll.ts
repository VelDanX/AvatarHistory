/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { RelationshipStore, UserStore } from "@api/Stores";

import {
    DEFAULT_STAGGER_MS,
    GATEWAY_POLL_MIN_INTERVAL_MS,
    MAX_POLL_INTERVAL_MS,
    MIN_POLL_INTERVAL_MS
} from "./config";
import { getLastSeenAt, listTrackedUsers } from "./store";

export function getFriendIds(): string[] {
    const ids: string[] = [];
    try {
        for (const rel of RelationshipStore.getFriends()) {
            const id = typeof rel?.id === "string" ? rel.id : typeof rel?.user?.id === "string" ? rel.user.id : undefined;
            if (id) ids.push(id);
        }
    } catch {
        // The store is a snapshot owned by the loader; an unavailable snapshot
        // simply means there are no friends to add.
    }
    return ids;
}

/** Target ids for the sweep (friends + tracked, minus self), stalest first. */
export function sweepTargetIds(includeFriends: boolean): string[] {
    const ids = new Set<string>();
    if (includeFriends) {
        for (const id of getFriendIds()) ids.add(id);
    }
    for (const id of listTrackedUsers()) ids.add(id);
    const self = UserStore.getCurrentUser();
    if (self?.id) ids.delete(self.id);
    return [...ids].sort((a, b) => getLastSeenAt(a) - getLastSeenAt(b));
}

/** Auto interval, whole seconds: one request per stagger across the tracked set. */
export function smartPollIntervalSeconds(includeFriends: boolean): number {
    const pacedMs = Math.max(1, sweepTargetIds(includeFriends).length) * DEFAULT_STAGGER_MS;
    const clampedMs = Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, pacedMs));
    return Math.max(1, Math.round(clampedMs / 1000));
}

/** Auto-mode sweep interval in ms, with the gateway stream taken into account. */
export function autoPollIntervalMs(includeFriends: boolean, gatewayOn: boolean): number {
    const pacedMs = smartPollIntervalSeconds(includeFriends) * 1000;
    if (!gatewayOn) return pacedMs;
    return Math.min(MAX_POLL_INTERVAL_MS, Math.max(GATEWAY_POLL_MIN_INTERVAL_MS, pacedMs));
}
