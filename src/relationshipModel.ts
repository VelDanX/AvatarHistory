/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Relationship state per signed-in account.
 *
 * Equicord-2 can run several accounts in one process, while the host stores
 * `UserStore.getCurrentUser()` and `RelationshipStore` for only one of them
 * (the last READY). Any decision based on those stores therefore depends on
 * which account happened to be active at that moment. This module keeps the
 * gateway-provided relationship lists separately for every account.
 */
interface AccountState {
    selfId: string | null;
    friends: Set<string>;
}

export interface GatewayContext {
    accountId?: string | null;
}

const accounts = new Map<string, AccountState>();
const knownSelfIds = new Set<string>();
const knownUsers = new Map<string, { id: string; username?: string; global_name?: string | null; globalName?: string | null; avatar?: string | null; }>();

export function accountIdFromContext(context?: GatewayContext | null): string | undefined {
    return typeof context?.accountId === "string" && context.accountId
        ? context.accountId
        : undefined;
}

function stateFor(accountId: string): AccountState {
    let state = accounts.get(accountId);
    if (!state) {
        state = { selfId: null, friends: new Set<string>() };
        accounts.set(accountId, state);
    }
    return state;
}

export function rememberUser(user: any): void {
    if (!user || typeof user !== "object" || typeof user.id !== "string" || !user.id) return;
    const previous = knownUsers.get(user.id);
    knownUsers.set(user.id, {
        id: user.id,
        username: user.username ?? previous?.username,
        global_name: user.global_name ?? previous?.global_name,
        globalName: user.globalName ?? previous?.globalName,
        avatar: user.avatar !== undefined ? user.avatar : previous?.avatar
    });
}

export function rememberUsers(users: Iterable<any> | undefined): void {
    if (!users) return;
    for (const user of users) rememberUser(user);
}

export function knownUser(userId: string) {
    return knownUsers.get(userId);
}

function relationshipId(relationship: any): string | undefined {
    if (typeof relationship?.id === "string") return relationship.id;
    if (typeof relationship?.user_id === "string") return relationship.user_id;
    if (typeof relationship?.user?.id === "string") return relationship.user.id;
    return undefined;
}

export function applyReady(accountId: string | undefined, data: any): void {
    if (!accountId) return;
    const state = stateFor(accountId);
    rememberUsers(data?.users);
    rememberUser(data?.user);
    const selfId = data?.user?.id;
    if (typeof selfId === "string" && selfId) {
        state.selfId = selfId;
        knownSelfIds.add(selfId);
    }
    if (Array.isArray(data?.relationships)) {
        const friends = new Set<string>();
        for (const relationship of data.relationships) {
            if (Number(relationship?.type) !== 1) continue;
            const id = relationshipId(relationship);
            if (id) friends.add(id);
        }
        state.friends = friends;
    }
}

export function applyRelationshipAdd(accountId: string | undefined, data: any): void {
    if (!accountId) return;
    const relationship = data?.relationship ?? data;
    if (Number(relationship?.type) !== 1) return;
    rememberUser(relationship?.user);
    const id = relationshipId(relationship);
    if (!id) return;
    stateFor(accountId).friends.add(id);
}

export function applyRelationshipRemove(accountId: string | undefined, data: any): void {
    if (!accountId) return;
    const relationship = data?.relationship ?? data;
    const id = relationshipId(relationship);
    if (!id) return;
    stateFor(accountId).friends.delete(id);
}

export function isFriendOfAccount(accountId: string | undefined, userId: string): boolean {
    if (!accountId) return false;
    return accounts.get(accountId)?.friends.has(userId) ?? false;
}

export function isFriendOfAnyAccount(userId: string): boolean {
    for (const state of accounts.values()) {
        if (state.friends.has(userId)) return true;
    }
    return false;
}

export function isSelfOfAccount(accountId: string | undefined, userId: string): boolean {
    if (accountId) {
        const state = accounts.get(accountId);
        if (state) return state.selfId === userId;
    }
    return knownSelfIds.has(userId);
}

export function isKnownSelf(userId: string): boolean {
    return knownSelfIds.has(userId);
}

export function allFriendIds(): string[] {
    const ids = new Set<string>();
    for (const state of accounts.values()) {
        for (const id of state.friends) ids.add(id);
    }
    return [...ids];
}

export function allSelfIds(): string[] {
    return [...knownSelfIds];
}

export function knownAccountIds(): string[] {
    return [...accounts.keys()];
}
