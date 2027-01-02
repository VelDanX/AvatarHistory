/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { log } from "@utils/Logger";

import {
    accountIdFromContext,
    applyReady,
    applyRelationshipAdd,
    applyRelationshipRemove,
    type GatewayContext,
    isSelfOfAccount,
    rememberUser
} from "../relationshipModel";
import { whenStoreLoaded } from "../services";
import { settings } from "../settings";
import { fillHistoryGaps, pullRecentFromServer, recordUserAvatar, recordUserIfChanged, resolveKnownUser, shouldTrack } from "../tracking";
import type { KnownUser } from "../tracking";
import { redrawSettings } from "../ui/common";

function recordFromGateway(source: string, rawUser: unknown, accountId?: string, after?: () => void): void {
    let finished = false;
    const finish = (): void => {
        if (finished) return;
        finished = true;
        try {
            after?.();
        } catch (e) {
            log.warn(`Gateway ${source}: follow-up failed`, e);
        }
    };
    if (!rawUser || typeof rawUser !== "object") {
        log.info(`Gateway ${source}: no user object`);
        return finish();
    }
    const user = rawUser as KnownUser;
    rememberUser(user);
    const userId = user.id;
    if (typeof userId !== "string" || !userId || user.avatar === undefined) return finish();

    const isSelf = typeof userId === "string" && isSelfOfAccount(accountId, userId);
    const selfOnlySource = isSelf && (source === "USER_UPDATE" || source === "READY");
    // `gatewaySync` is the switch for the four avatar-bearing chat/presence
    // events; self updates through USER_UPDATE/READY stay tied to trackSelf,
    // and bulk member chunks are a passive member-data source like on web.
    if (!settings.store.gatewaySync && source !== "GUILD_MEMBERS_CHUNK" && !selfOnlySource) return finish();
    if (!shouldTrack(userId, accountId)) return finish();

    whenStoreLoaded(() => {
        if (!settings.store.gatewaySync && source !== "GUILD_MEMBERS_CHUNK") {
            const stillSelf = isSelfOfAccount(accountId, userId);
            if (!(stillSelf && (source === "USER_UPDATE" || source === "READY"))) return finish();
        }
        if (!shouldTrack(userId, accountId)) return finish();
        const pending = recordUserIfChanged(user, accountId);
        if (pending) {
            pending.catch(e => log.warn(`Gateway ${source}: failed to record ${userId}`, e)).finally(finish);
        } else {
            finish();
        }
    });
}

function withAccount(handler: (data: Record<string, any>, accountId?: string) => void) {
    return (data: Record<string, any>, _event?: string, context?: GatewayContext | null) => {
        handler(data, accountIdFromContext(context));
    };
}

export const gateway = {
    READY: withAccount((data, accountId) => {
        // READY carries the account's own user id and full relationship list.
        // Record them per account before any tracking decision.
        applyReady(accountId, data);
        // The plugin starts before the gateway READY on Phoenix, so the
        // startup sweep ran without a current user or cached friends.
        // Record self first, then run both follow-ups so the recent pull
        // sees the live hash and can skip the archived twin.
        recordFromGateway("READY", data?.user, accountId, () => {
            void fillHistoryGaps().catch(e => log.warn("READY gap fill failed", e));
            void pullRecentFromServer();
        });
    }),
    USER_UPDATE: withAccount((data, accountId) => {
        recordFromGateway("USER_UPDATE", data?.user ?? data, accountId);
    }),
    GUILD_MEMBER_UPDATE: withAccount((data, accountId) => {
        recordFromGateway("GUILD_MEMBER_UPDATE", data?.user, accountId);
    }),
    GUILD_MEMBERS_CHUNK: withAccount((data, accountId) => {
        if (!Array.isArray(data?.members)) return;
        for (const member of data.members) {
            const user = member?.user;
            if (user) recordFromGateway("GUILD_MEMBERS_CHUNK", user, accountId);
        }
    }),
    MESSAGE_CREATE: withAccount((data, accountId) => {
        recordFromGateway("MESSAGE_CREATE", data?.author, accountId);
    }),
    PRESENCE_UPDATE: withAccount((data, accountId) => {
        // A presence user object may be `{ id }` only; without an avatar
        // field it must not read as "default avatar".
        if (data?.user && "avatar" in data.user) {
            recordFromGateway("PRESENCE_UPDATE", data.user, accountId);
        }
    }),
    RELATIONSHIP_REMOVE: withAccount((data, accountId) => {
        applyRelationshipRemove(accountId, data);
        // Friend auto-tracking is derived from this account's relationship
        // model, so a removed friend disappears from the tracked list on the
        // next redraw unless they were added to tracking manually.
        redrawSettings();
    }),
    RELATIONSHIP_ADD: withAccount((data, accountId) => {
        // A newly added friend must be tracked right away: record their
        // current avatar immediately and note the current user relationship.
        const relationship = data?.relationship ?? data;
        if (!relationship || Number(relationship.type) !== 1) return;
        applyRelationshipAdd(accountId, data);
        const user: KnownUser | undefined = relationship.user
            ?? (typeof relationship.id === "string" ? resolveKnownUser(relationship.id) : undefined);
        if (!settings.store.gatewaySync || !settings.store.trackFriends) return;
        if (!user || typeof user.id !== "string" || typeof user.avatar !== "string" || !user.avatar) return;
        whenStoreLoaded(() => {
            if (!settings.store.gatewaySync || !settings.store.trackFriends) return;
            recordUserAvatar(user as KnownUser).catch(e => log.warn("Gateway RELATIONSHIP_ADD: failed to record", e));
        });
    })
};
