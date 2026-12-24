/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { UserStore } from "@api/Stores";
import { log } from "@utils/Logger";

import { whenStoreLoaded } from "../services";
import { settings } from "../settings";
import { fillHistoryGaps, pullRecentFromServer, recordUserIfChanged, shouldTrack } from "../tracking";
import type { KnownUser } from "../tracking";

function recordFromGateway(source: string, rawUser: unknown, after?: () => void): void {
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
    if (!rawUser || typeof rawUser !== "object") return finish();
    const user = rawUser as KnownUser;
    const userId = user.id;
    if (typeof userId !== "string" || !userId || user.avatar === undefined) return finish();

    const self = UserStore.getCurrentUser();
    const isSelf = !!self && self.id === userId;
    const selfOnlySource = isSelf && (source === "USER_UPDATE" || source === "READY");
    // `gatewaySync` is the switch for the four avatar-bearing chat/presence
    // events; self updates through USER_UPDATE/READY stay tied to trackSelf,
    // and bulk member chunks are a passive member-data source like on web.
    if (!settings.store.gatewaySync && source !== "GUILD_MEMBERS_CHUNK" && !selfOnlySource) return finish();
    if (!shouldTrack(userId)) return finish();

    whenStoreLoaded(() => {
        if (!settings.store.gatewaySync && source !== "GUILD_MEMBERS_CHUNK") {
            const freshSelf = UserStore.getCurrentUser();
            const stillSelf = !!freshSelf && freshSelf.id === userId;
            if (!(stillSelf && (source === "USER_UPDATE" || source === "READY"))) return finish();
        }
        if (!shouldTrack(userId)) return finish();
        const pending = recordUserIfChanged(user);
        if (pending) {
            pending.catch(e => log.warn(`Gateway ${source}: failed to record ${userId}`, e)).finally(finish);
        } else {
            finish();
        }
    });
}

export const gateway = {
    READY(data: Record<string, any>) {
        // The plugin starts before the gateway READY on Phoenix, so the
        // startup sweep ran without a current user or cached friends.
        // Record self first, then run both follow-ups so the recent pull
        // sees the live hash and can skip the archived twin.
        recordFromGateway("READY", data?.user, () => {
            void fillHistoryGaps().catch(e => log.warn("READY gap fill failed", e));
            void pullRecentFromServer();
        });
    },
    USER_UPDATE(data: Record<string, any>) {
        recordFromGateway("USER_UPDATE", data?.user ?? data);
    },
    GUILD_MEMBER_UPDATE(data: Record<string, any>) {
        recordFromGateway("GUILD_MEMBER_UPDATE", data?.user);
    },
    GUILD_MEMBERS_CHUNK(data: Record<string, any>) {
        if (!Array.isArray(data?.members)) return;
        for (const member of data.members) {
            const user = member?.user;
            if (user) recordFromGateway("GUILD_MEMBERS_CHUNK", user);
        }
    },
    MESSAGE_CREATE(data: Record<string, any>) {
        recordFromGateway("MESSAGE_CREATE", data?.author);
    },
    PRESENCE_UPDATE(data: Record<string, any>) {
        // A presence user object may be `{ id }` only; without an avatar
        // field it must not read as "default avatar".
        if (data?.user && "avatar" in data.user) recordFromGateway("PRESENCE_UPDATE", data.user);
    }
};
