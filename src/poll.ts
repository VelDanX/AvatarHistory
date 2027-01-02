/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { UserStore } from "@api/Stores";

import {
    DEFAULT_STAGGER_MS,
    GATEWAY_POLL_MIN_INTERVAL_MS,
    MAX_POLL_INTERVAL_MS,
    MIN_POLL_INTERVAL_MS
} from "./config";
import { allFriendIds, allSelfIds } from "./relationshipModel";
import { getLastSeenAt, listTrackedUsers } from "./store";

export function getFriendIds(): string[] {
    return allFriendIds();
}

/** Target ids for the sweep (friends + tracked, minus self), stalest first. */
export function sweepTargetIds(includeFriends: boolean): string[] {
    const ids = new Set<string>();
    if (includeFriends) {
        for (const id of getFriendIds()) ids.add(id);
    }
    for (const id of listTrackedUsers()) ids.add(id);
    for (const id of allSelfIds()) ids.delete(id);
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
