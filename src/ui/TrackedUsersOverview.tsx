/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { useSettings } from "@api/Settings";
import { CopyIcon, TrashIcon } from "@components/Icons";
import { classNameFactory } from "@utils/css";
import { copyWithToast } from "@utils/discord";
import { FluxDispatcher, IconUtils, RelationshipStore, showToast, useEffect, useLayoutEffect, useReducer, UserStore } from "@webpack/common";

import { sweepTargetIds } from "../poll";
import { settings } from "../settings";
import { setTracked, subscribeTracked } from "../store";
import { markOwnRequest } from "../sync/ownRequests";

const cl = classNameFactory("vc-avh-");
const SETTINGS_PATHS = ["plugins.AvatarHistory.*"] satisfies NonNullable<Parameters<typeof useSettings>[0]>;

export function TrackedUsersOverview() {
    useSettings(SETTINGS_PATHS);
    const [, force] = useReducer(x => x + 1, 0);

    useEffect(() => {
        const unsubTracked = subscribeTracked(force);
        // USER_UPDATE / GUILD_MEMBER_UPDATE / presence traffic is bursty while
        // the settings tab is open; coalesce the redraws instead of rebuilding
        // and re-sorting the whole tracked list on every event.
        let refreshTimer: ReturnType<typeof setTimeout> | null = null;
        const scheduleRefresh = (): void => {
            if (refreshTimer != null) return;
            refreshTimer = setTimeout(() => {
                refreshTimer = null;
                force();
            }, 300);
        };
        const unsubFlux = ([
            "RELATIONSHIP_ADD",
            "RELATIONSHIP_REMOVE",
            "RELATIONSHIP_UPDATE",
            "USER_UPDATE",
            "CURRENT_USER_UPDATE",
            "GUILD_MEMBER_UPDATE",
        ] as const).map(ev => {
            const cb = () => scheduleRefresh();
            FluxDispatcher.subscribe(ev, cb);
            return () => FluxDispatcher.unsubscribe(ev, cb);
        });
        return () => {
            unsubTracked();
            if (refreshTimer != null) clearTimeout(refreshTimer);
            for (const unsub of unsubFlux) unsub();
        };
    }, []);

    const self = UserStore.getCurrentUser();
    const ids = sweepTargetIds(settings.store.trackFriends);
    if (self && settings.store.trackSelf) ids.push(self.id);

    const entries = [...new Set(ids)].map(id => {
        const user = UserStore.getUser(id) ?? (self?.id === id ? self : undefined);
        const source = self && id === self.id
            ? "self"
            : settings.store.trackFriends && RelationshipStore.isFriend(id)
                ? "friend"
                : "manual";
        const avatarUrl = user
            ? user.getAvatarURL(void 0, 64, true)
            : IconUtils.getDefaultAvatarURL(id);
        return {
            id,
            user,
            avatarUrl,
            source,
            name: user?.globalName ?? user?.username ?? "Unknown user",
            isSelf: source === "self",
            isFriend: source === "friend",
            isManual: source === "manual",
        };
    }).sort((a, b) => a.name.localeCompare(b.name));

    // Mark these images as plugin requests before the browser records their
    // resource entries; mark again only when the set of URLs changes.
    const avatarKey = entries.map(entry => entry.avatarUrl).join("\n");
    useLayoutEffect(() => {
        if (!avatarKey) return;
        for (const url of avatarKey.split("\n")) markOwnRequest(url);
    }, [avatarKey]);

    return (
        <div className={cl("tracked-overview")}>
            <div className={cl("tracked-overview-header")}>
                <span className={cl("tracked-overview-title")}>Tracked users</span>
                <span className={cl("tracked-overview-count")}>
                    <span aria-hidden="true">·</span>{entries.length}
                </span>
            </div>
            {entries.length === 0 ? (
                <div className={cl("tracked-overview-empty")}>
                    Nothing tracked yet — enable a toggle below or use right-click → "Track avatar changes".
                </div>
            ) : (
                <div className={cl("tracked-overview-list")}>
                    {entries.map(entry => {
                        return (
                            <div className={cl("tracked-overview-row")} key={entry.id}>
                                <img
                                    className={cl("tracked-overview-avatar")}
                                    src={entry.avatarUrl}
                                    alt=""
                                />
                                <div className={cl("tracked-overview-main")}>
                                    <span className={cl("tracked-overview-name")}>{entry.name}</span>
                                    <button
                                        type="button"
                                        className={cl("tracked-overview-id")}
                                        onClick={() => {
                                            void copyWithToast(entry.id, "User ID copied").catch(() => {
                                                showToast({ text: "Failed to copy user ID", variant: "critical" });
                                            });
                                        }}
                                        title="Copy User ID"
                                    >
                                        <CopyIcon width={12} height={12} />
                                        {entry.id}
                                    </button>
                                </div>
                                <span className={cl(`tracked-overview-source tracked-overview-source-${entry.source}`)}>
                                    {entry.isSelf ? "you" : entry.isFriend ? "friend" : "manual"}
                                </span>
                                {entry.isManual ? (
                                    <button
                                        type="button"
                                        className={cl("tracked-overview-remove")}
                                        onClick={() => {
                                            void setTracked(entry.id, false).catch(() => {
                                                showToast({ text: "Failed to update tracking", variant: "critical" });
                                            });
                                        }}
                                        title="Remove from tracking"
                                        aria-label="Remove from tracking"
                                    >
                                        <TrashIcon width={14} height={14} />
                                    </button>
                                ) : (
                                    // Keeps the source pill in one column across rows
                                    // where the remove button has nothing to remove.
                                    <span className={cl("tracked-overview-remove-slot")} aria-hidden="true" />
                                )}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}
