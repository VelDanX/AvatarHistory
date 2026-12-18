// @description Passively save avatar history of tracked users and browse it from their profile
// @version 0.1.0
// @author VelDanX
// @permissions gateway discord-read

/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/*
 * Sunbird port of the Equicord AvatarHistory plugin for Discord Phoenix.
 *
 * The Sunbird runtime is QuickJS with a typed `phoenix` object: no DOM, no
 * React, no IndexedDB and no binary fetch response, so this build keeps the
 * core metadata history and the profile/history UI, while local image copies
 * and "set as avatar" stay in the Equicord version until Phoenix exposes
 * binary file access to plugins.
 */

const STORAGE_KEY = "state";
const HISTORY_VERSION = 1;
const HASH_RE = /^(a_)?[0-9a-f]{32}$/i;
const USER_ID_RE = /^\d{15,21}$/;
const AVATAR_ID_RE = /^\d{15,21}$/;
const MIN_TIMESTAMP_MS = Date.UTC(2000, 0, 1);
const MAX_RECORDS_PER_USER = 500;
const MAX_USERS = 10_000;
const MAX_RECORDS_TOTAL = 100_000;
const FLUSH_INTERVAL_MS = 1_500;
const FRIENDS_REFRESH_MS = 10 * 60_000;

const settings = phoenix.settings.define({
    trackSelf: {
        type: "switch",
        title: "Track my avatar changes",
        description: "Automatically record your own avatar history",
        default: true,
        onChange() { wakePoll(); },
    },
    trackFriends: {
        type: "switch",
        title: "Track friends' avatar changes",
        description: "Automatically record avatars of all friends",
        default: false,
        onChange() { wakePoll(); },
    },
    pollTracked: {
        type: "switch",
        title: "Periodically re-check tracked users",
        description: "Check tracked users' current avatars in the background",
        default: true,
        onChange() { wakePoll(); },
    },
    pollIntervalSeconds: {
        type: "number",
        title: "Poll interval (seconds)",
        description: "How often tracked users are re-checked (30-1800 seconds)",
        default: 300,
        onChange() { wakePoll(); },
    },
    gatewaySync: {
        type: "switch",
        title: "Read avatar updates from gateway events",
        description: "Record avatar changes carried by message and user events",
        default: true,
        onChange() { wakePoll(); },
    },
    notice: {
        type: "notice",
        title: "Local image copies and 'Set as avatar' need binary access that Sunbird does not expose to JavaScript plugins yet. History entries keep Discord CDN links.",
    },
    importJson: {
        type: "text",
        title: "Import history JSON",
        description: "Paste an AvatarHistory export (JSON) and press Import below",
        default: "",
    },
    syncRecent: {
        type: "button",
        title: "Sync recent avatars from Discord",
        onPress() {
            pullRecentFromServer()
                .then(added => toast(added ? `AvatarHistory: ${added} avatar(s) restored` : "AvatarHistory: nothing new"))
                .catch(() => toast("AvatarHistory: failed to sync recent avatars"));
        },
    },
    openLightbox: {
        type: "button",
        title: "Open my avatar lightbox",
        onPress() {
            ensureSelf().then(id => {
                if (!id) {
                    toast("AvatarHistory: current user is not ready yet");
                    return;
                }
                openViewer(id, 0);
            }).catch(() => toast("AvatarHistory: failed to open lightbox"));
        },
    },
    exportJson: {
        type: "button",
        title: "Copy all history (JSON)",
        onPress() {
            try {
                phoenix.ui.copy(JSON.stringify(exportHistory()));
                toast("AvatarHistory: history JSON copied");
            } catch {
                toast("AvatarHistory: export failed");
            }
        },
    },
    importAction: {
        type: "button",
        title: "Import history from the text field above",
        onPress() {
            const result = importHistory(settings.importJson || "");
            toast(result.error
                ? `AvatarHistory: import failed (${result.error})`
                : result.imported
                    ? `AvatarHistory: imported ${result.imported} record(s)`
                    : "AvatarHistory: no new records");
        },
    },
});

let stopped = false;
let dirty = false;
let reschedulePoll = false;
let selfId = null;
let profileTab = null;
let historyPanel = null;
let historyPanelUser = null;
let friendsFetchedAt = 0;
const friendIds = new Set();
const menuRemovers = [];
const uiRemovers = [];
/** Selected lightbox record per user (hash identity, like the Equicord plugin). */
const viewers = new Map();

const state = loadState();
const trackedSet = new Set(state.tracked);

function logInfo(message) {
    try { phoenix.log.info(message); } catch { /* noop */ }
}
function logDebug(message) {
    try { phoenix.log.debug(message); } catch { /* noop */ }
}
function logWarn(message, err) {
    try { phoenix.log.warn(err ? `${message}: ${err}` : message); } catch { /* noop */ }
}
function toast(message) {
    try { phoenix.ui.toast(String(message)); } catch { /* noop */ }
}

/** Phoenix reports desktop systems by OS name on some builds, "desktop" on others. */
function isDesktopPlatform() {
    const platform = phoenix.platform;
    return platform === "desktop" || platform === "windows" || platform === "linux" || platform === "macos";
}

function isSessionPendingError(err) {
    const text = String(err && err.message ? err.message : err);
    return /has not made an API request|no session/i.test(text);
}

function chooseDialog(options) {
    if (!phoenix.ui || typeof phoenix.ui.choose !== "function") return Promise.resolve(-1);
    try {
        return Promise.resolve(phoenix.ui.choose(options)).catch(err => {
            logWarn("Dialog failed", err);
            return -1;
        });
    } catch (err) {
        logWarn("Dialog failed", err);
        return Promise.resolve(-1);
    }
}

function sameHash(a, b) {
    return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}

function sanitizeRecord(value, now = Date.now()) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    if (typeof value.hash !== "string" || !HASH_RE.test(value.hash)) return null;
    if (typeof value.timestamp !== "number" || !Number.isFinite(value.timestamp) || value.timestamp < MIN_TIMESTAMP_MS) return null;
    const hash = value.hash.toLowerCase();
    const format = value.format === "gif" || value.format === "webp" || value.format === "png"
        ? value.format
        : hash.startsWith("a_") ? "gif" : "png";
    const avatarId = typeof value.avatarId === "string" && AVATAR_ID_RE.test(value.avatarId)
        ? value.avatarId
        : undefined;
    return {
        hash,
        ...(avatarId ? { avatarId } : {}),
        timestamp: Math.min(value.timestamp, now),
        format,
        size: 0,
        hasBlob: false,
        width: 0,
        height: 0,
    };
}

function sortRecords(records) {
    records.sort((a, b) => b.timestamp - a.timestamp);
}

function loadState() {
    const empty = { version: HISTORY_VERSION, users: {}, tracked: [] };
    let raw;
    try { raw = phoenix.storage.get(STORAGE_KEY); } catch { raw = undefined; }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty;

    const now = Date.now();
    const users = {};
    let recordBudget = 0;
    if (raw.users && typeof raw.users === "object" && !Array.isArray(raw.users)) {
        for (const [userId, entry] of Object.entries(raw.users)) {
            if (!USER_ID_RE.test(userId) || Object.keys(users).length >= MAX_USERS) continue;
            const records = [];
            const source = Array.isArray(entry) ? entry : entry && Array.isArray(entry.records) ? entry.records : [];
            for (const item of source) {
                if (recordBudget >= MAX_RECORDS_TOTAL || records.length >= MAX_RECORDS_PER_USER) break;
                const rec = sanitizeRecord(item, now);
                if (!rec || records.some(r => sameHash(r.hash, rec.hash))) continue;
                records.push(rec);
                recordBudget++;
            }
            sortRecords(records);
            const lastSeenAt = entry && typeof entry === "object" && !Array.isArray(entry)
                && typeof entry.lastSeenAt === "number" && Number.isFinite(entry.lastSeenAt)
                ? Math.min(entry.lastSeenAt, now)
                : 0;
            if (records.length || lastSeenAt > 0) users[userId] = { records, lastSeenAt };
        }
    }
    const tracked = Array.isArray(raw.tracked)
        ? [...new Set(raw.tracked.filter(id => typeof id === "string" && USER_ID_RE.test(id)))]
        : [];
    return { version: HISTORY_VERSION, users, tracked };
}

function markDirty() {
    dirty = true;
}
function flushState() {
    if (!dirty) return;
    dirty = false;
    try {
        phoenix.storage.set(STORAGE_KEY, state);
    } catch (err) {
        dirty = true;
        logWarn("Failed to save avatar history", err);
    }
}

function ensureEntry(userId) {
    let entry = state.users[userId];
    if (!entry) {
        entry = { records: [], lastSeenAt: 0 };
        state.users[userId] = entry;
    }
    return entry;
}

function updateProfileView(userId) {
    try { profileTab?.update?.(userId); } catch { /* noop */ }
    updateHistoryPanel();
}

function copyText(text, okMessage, failMessage) {
    try {
        phoenix.ui.copy(text);
        toast(okMessage);
    } catch {
        toast(failMessage);
    }
}

function avatarUrl(userId, rec, size = 256) {
    const ext = rec.format === "gif" ? "gif" : rec.format === "webp" ? "webp" : "png";
    const base = rec.avatarId
        ? `https://cdn.discordapp.com/avatars/${userId}/archived/${rec.avatarId}/${rec.hash}`
        : `https://cdn.discordapp.com/avatars/${userId}/${rec.hash}`;
    return `${base}.${ext}?size=${size}`;
}

function recordSeen(userId, hash, avatarId, timestamp = Date.now()) {
    if (!USER_ID_RE.test(userId) || !HASH_RE.test(hash)) return false;
    const rec = sanitizeRecord({
        hash,
        timestamp,
        avatarId,
        format: hash.startsWith("a_") ? "gif" : "png",
        size: 0,
        hasBlob: false,
        width: 0,
        height: 0,
    }, timestamp);
    if (!rec) return false;

    const entry = ensureEntry(userId);
    const existing = entry.records.find(r => sameHash(r.hash, rec.hash));
    if (existing) {
        let changed = false;
        if (rec.avatarId && existing.avatarId !== rec.avatarId) {
            existing.avatarId = rec.avatarId;
            changed = true;
        }
        if (rec.timestamp > existing.timestamp && entry.records[0] !== existing) {
            existing.timestamp = rec.timestamp;
            sortRecords(entry.records);
            changed = true;
        }
        if (changed) {
            markDirty();
            updateProfileView(userId);
        }
        return changed;
    }

    entry.records.push(rec);
    sortRecords(entry.records);
    if (entry.records.length > MAX_RECORDS_PER_USER) entry.records.length = MAX_RECORDS_PER_USER;
    markDirty();
    updateProfileView(userId);
    return true;
}

function setLastSeen(userId, at = Date.now()) {
    if (!USER_ID_RE.test(userId)) return;
    const entry = ensureEntry(userId);
    if (Math.abs(entry.lastSeenAt - at) < 1000) return;
    entry.lastSeenAt = at;
    markDirty();
}

function shouldTrack(userId) {
    if (!USER_ID_RE.test(userId)) return false;
    if (selfId && userId === selfId) return Boolean(settings.trackSelf);
    if (trackedSet.has(userId)) return true;
    return Boolean(settings.trackFriends) && friendIds.has(userId);
}

function recordFromUser(user) {
    if (!user || typeof user !== "object") return;
    const userId = user.id;
    if (typeof userId !== "string" || !USER_ID_RE.test(userId)) return;
    if (!selfId && userId === phoenix.here?.()?.userId) selfId = userId;
    if (!shouldTrack(userId)) return;
    if (user.avatar === null) {
        setLastSeen(userId);
        return;
    }
    if (typeof user.avatar !== "string" || !HASH_RE.test(user.avatar)) return;
    const hash = user.avatar.toLowerCase();
    const entry = state.users[userId];
    const newest = entry?.records[0];
    if (newest && sameHash(newest.hash, hash)) {
        setLastSeen(userId);
        return;
    }
    recordSeen(userId, hash);
    setLastSeen(userId);
    logInfo(`Recorded avatar ${hash} for ${userId}`);
}

function setTracked(userId, on) {
    if (!USER_ID_RE.test(userId)) return;
    if (on) trackedSet.add(userId);
    else trackedSet.delete(userId);
    state.tracked = [...trackedSet];
    markDirty();
}

function formatDate(timestamp) {
    try {
        return new Date(timestamp).toLocaleString("en-US", {
            year: "numeric",
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
        });
    } catch {
        return new Date(timestamp).toISOString();
    }
}

function viewerState(userId) {
    const recs = state.users[userId]?.records ?? [];
    const hash = viewers.get(userId);
    const index = hash ? recs.findIndex(r => sameHash(r.hash, hash)) : -1;
    return { recs, hash, index, rec: index >= 0 ? recs[index] : null };
}

function updateHistoryPanel() {
    const ui = phoenix.ui;
    if (!ui || typeof ui.addUserPanel !== "function") return;
    if (!historyPanelUser || !viewers.has(historyPanelUser)) {
        try { historyPanel?.update?.(null); } catch { /* noop */ }
        historyPanelUser = null;
        return;
    }
    const userId = historyPanelUser;
    const { recs, index, rec } = viewerState(userId);
    if (index < 0 || !rec) {
        try { historyPanel?.update?.(null); } catch { /* noop */ }
        return;
    }
    const url = avatarUrl(userId, rec, 256);
    const panel = {
        image: url,
        title: `Avatar history ${index + 1}/${recs.length}`,
        subtitle: `${formatDate(rec.timestamp)} · ${rec.hash.slice(0, 12)}`,
        progress: {
            value: (index + 1) / recs.length,
            start: String(index + 1),
            end: String(recs.length),
        },
        buttons: [
            { label: "Previous", onPress() { stepViewer(userId, -1); } },
            { label: "Next", onPress() { stepViewer(userId, 1); } },
            {
                label: "Copy URL",
                onPress() {
                    copyText(avatarUrl(userId, rec, 1024), "Avatar URL copied", "Failed to copy avatar URL");
                },
            },
            { label: "Close", onPress() { closeViewer(userId); } },
        ],
    };
    try {
        if (historyPanel) historyPanel.update(panel);
        else historyPanel = ui.addUserPanel(panel);
    } catch (err) {
        logDebug("User panel update failed: " + err);
    }
}

function openViewer(userId, target) {
    const recs = state.users[userId]?.records ?? [];
    if (!recs.length) {
        toast("No avatars recorded yet");
        return;
    }
    let rec = null;
    if (typeof target === "number") {
        const n = recs.length;
        rec = recs[((target % n) + n) % n];
    } else if (typeof target === "string") {
        rec = recs.find(r => sameHash(r.hash, target)) ?? recs[0];
    } else {
        rec = recs[0];
    }
    if (!rec) return;
    viewers.set(userId, rec.hash);
    historyPanelUser = userId;
    updateProfileView(userId);
}

function stepViewer(userId, delta) {
    const { recs, index } = viewerState(userId);
    if (!recs.length) {
        closeViewer(userId);
        return;
    }
    const current = index < 0 ? 0 : index;
    openViewer(userId, (current + delta + recs.length) % recs.length);
}

function closeViewer(userId) {
    viewers.delete(userId);
    if (historyPanelUser === userId) {
        historyPanelUser = null;
        try { historyPanel?.update?.(null); } catch { /* noop */ }
    }
    updateProfileView(userId);
}

function deleteRecord(userId, hash) {
    const entry = state.users[userId];
    if (!entry) return;
    const before = viewerState(userId);
    const wasViewed = viewers.has(userId) && sameHash(viewers.get(userId), hash);
    const next = entry.records.filter(r => !sameHash(r.hash, hash));
    if (next.length === entry.records.length) return;
    if (next.length) entry.records = next;
    else delete state.users[userId];
    if (wasViewed) {
        if (next.length) viewers.set(userId, next[Math.min(before.index, next.length - 1)].hash);
        else {
            viewers.delete(userId);
            if (historyPanelUser === userId) {
                historyPanelUser = null;
                try { historyPanel?.update?.(null); } catch { /* noop */ }
            }
        }
    }
    markDirty();
    updateProfileView(userId);
    toast("Avatar deleted");
}

function confirmDeleteRecord(userId, hash) {
    chooseDialog({
        title: "Delete avatar record?",
        message: "This removes the record from your local history.",
        options: [{ label: "Delete", danger: true }, { label: "Cancel" }],
    }).then(picked => {
        if (picked === 0) deleteRecord(userId, hash);
    }).catch(err => logWarn("Delete confirmation failed", err));
}

async function apiGet(path) {
    const res = await phoenix.discord.get(path);
    if (!res) return null;
    if (res.ok === false || (typeof res.status === "number" && res.status >= 400)) return null;
    return res.json();
}

async function ensureSelf() {
    if (selfId) return selfId;
    try {
        const here = phoenix.here?.();
        if (here?.userId && USER_ID_RE.test(here.userId)) {
            selfId = here.userId;
            return selfId;
        }
    } catch { /* noop */ }
    try {
        if (phoenix.discord && typeof phoenix.discord.me === "function") {
            const me = await phoenix.discord.me();
            if (me && typeof me.id === "string" && USER_ID_RE.test(me.id)) {
                selfId = me.id;
                recordFromUser(me);
                return selfId;
            }
        }
    } catch { /* noop */ }
    try {
        const me = await apiGet("/users/@me");
        if (me && typeof me.id === "string" && USER_ID_RE.test(me.id)) {
            selfId = me.id;
            recordFromUser(me);
        }
    } catch (err) {
        logDebug("Current user is not available yet: " + err);
    }
    return selfId;
}

async function refreshFriends(force = false) {
    if (!settings.trackFriends) {
        friendIds.clear();
        friendsFetchedAt = 0;
        return;
    }
    const now = Date.now();
    if (!force && friendsFetchedAt && now - friendsFetchedAt < FRIENDS_REFRESH_MS) return;
    try {
        const list = await apiGet("/users/@me/relationships");
        if (!Array.isArray(list)) return;
        friendIds.clear();
        for (const rel of list) {
            if (rel && rel.type === 1 && rel.user && typeof rel.user.id === "string" && USER_ID_RE.test(rel.user.id)) {
                friendIds.add(rel.user.id);
            }
        }
        friendsFetchedAt = now;
        for (const rel of list) {
            if (rel && rel.type === 1 && rel.user) recordFromUser(rel.user);
        }
    } catch (err) {
        logWarn("Failed to refresh friends list", err);
    }
}

async function rememberUser(userId) {
    if (typeof userId !== "string" || !USER_ID_RE.test(userId)) return;
    try {
        const user = await apiGet(userId === selfId ? "/users/@me" : `/users/${userId}`);
        if (!user || user.id !== userId) {
            toast("Failed to load user");
            return;
        }
        if (typeof user.avatar !== "string" || !HASH_RE.test(user.avatar)) {
            toast("No avatar to save");
            return;
        }
        const changed = recordSeen(userId, user.avatar);
        setLastSeen(userId);
        updateProfileView(userId);
        toast(changed ? "Avatar saved" : "Avatar already up to date");
    } catch (err) {
        logWarn("Failed to remember avatar", err);
        toast("Failed to load avatar");
    }
}

async function pullRecentFromServer() {
    const me = await ensureSelf();
    if (!me || !settings.trackSelf) return 0;
    try {
        const data = await apiGet("/users/@me/avatars");
        const list = Array.isArray(data) ? data : data && Array.isArray(data.avatars) ? data.avatars : null;
        if (!list) return 0;
        let added = 0;
        // The first recent entry is the current avatar; the rest are older and
        // must sort below it, not above it with a fresh Date.now() timestamp.
        const newestTs = state.users[me]?.records[0]?.timestamp ?? Date.now();
        let olderTs = Math.max(MIN_TIMESTAMP_MS, Math.min(Date.now(), newestTs) - 1);
        for (let i = 0; i < list.length; i++) {
            const item = list[i];
            if (!item || typeof item !== "object") continue;
            const hash = item.storage_hash ?? item.hash;
            if (typeof hash !== "string" || !HASH_RE.test(hash)) continue;
            const avatarId = typeof item.id === "string" && AVATAR_ID_RE.test(item.id) ? item.id : undefined;
            const existing = state.users[me]?.records.find(r => sameHash(r.hash, hash));
            if (existing) {
                if (avatarId && existing.avatarId !== avatarId) {
                    existing.avatarId = avatarId;
                    markDirty();
                    updateProfileView(me);
                }
                continue;
            }
            const timestamp = i === 0 ? Date.now() : olderTs;
            if (i !== 0) olderTs = Math.max(MIN_TIMESTAMP_MS, olderTs - 1);
            if (recordSeen(me, hash, avatarId, timestamp)) added++;
        }
        if (added) setLastSeen(me);
        return added;
    } catch (err) {
        if (isSessionPendingError(err)) logDebug("Recent avatars need the API session; will retry");
        else logWarn("Failed to pull recent avatars", err);
        return 0;
    }
}

async function checkUserOnServer(userId) {
    if (!shouldTrack(userId)) return;
    try {
        const user = await apiGet(`/users/${userId}`);
        if (user && user.id === userId) recordFromUser(user);
    } catch (err) {
        if (isSessionPendingError(err)) logDebug(`Check ${userId} waiting for API session`);
        else logWarn(`Failed to check ${userId}`, err);
    }
}

function sweepTargets() {
    const ids = new Set();
    if (settings.trackSelf && selfId) ids.add(selfId);
    for (const id of trackedSet) ids.add(id);
    if (settings.trackFriends) for (const id of friendIds) ids.add(id);
    return [...ids].sort((a, b) => (state.users[a]?.lastSeenAt ?? 0) - (state.users[b]?.lastSeenAt ?? 0));
}

async function sweep() {
    if (stopped || !settings.pollTracked) return;
    await ensureSelf();
    await refreshFriends();
    const targets = sweepTargets();
    for (const userId of targets) {
        if (stopped) break;
        if (!shouldTrack(userId)) continue;
        await checkUserOnServer(userId);
        await phoenix.sleep(400);
    }
}

function exportHistory() {
    return {
        version: HISTORY_VERSION,
        exportedAt: Date.now(),
        users: state.users,
        blobs: {},
    };
}

function importHistory(raw) {
    if (typeof raw !== "string" || !raw.trim()) return { imported: 0, error: "empty input" };
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return { imported: 0, error: "invalid JSON" }; }
    if (!parsed || typeof parsed !== "object" || parsed.version !== HISTORY_VERSION
        || !parsed.users || typeof parsed.users !== "object" || Array.isArray(parsed.users)) {
        return { imported: 0, error: "invalid avatar history file" };
    }
    const now = Date.now();
    let imported = 0;
    for (const [userId, recs] of Object.entries(parsed.users)) {
        if (!USER_ID_RE.test(userId) || !Array.isArray(recs)) continue;
        if (Object.keys(state.users).length >= MAX_USERS && !state.users[userId]) continue;
        const entry = ensureEntry(userId);
        for (const rawRec of recs) {
            if (entry.records.length >= MAX_RECORDS_PER_USER) break;
            const rec = sanitizeRecord(rawRec, now);
            if (!rec || entry.records.some(r => sameHash(r.hash, rec.hash))) continue;
            entry.records.push(rec);
            imported++;
        }
        if (entry.records.length) sortRecords(entry.records);
    }
    if (imported) {
        markDirty();
        try { profileTab?.update?.(); } catch { /* noop */ }
    }
    return { imported, error: null };
}

function registerMenuAction(options) {
    if (!phoenix.ui || typeof phoenix.ui.addMenuAction !== "function") return;
    try {
        menuRemovers.push(phoenix.ui.addMenuAction(options));
    } catch (err) {
        logWarn(`addMenuAction ${options.label} failed`, err);
    }
}

function userIdFromMenu(ctx) {
    const id = ctx?.userId ?? ctx?.id;
    return typeof id === "string" && USER_ID_RE.test(id) ? id : null;
}

function isSelfMenu(ctx, id) {
    return id != null && (id === (ctx?.currentUserId ?? selfId));
}

function registerUi() {
    registerMenuAction({
        target: "user",
        label: "Open avatar history",
        priority: 21,
        visible(ctx) { return userIdFromMenu(ctx) != null; },
        onPress(ctx) {
            const id = userIdFromMenu(ctx);
            if (!id) return;
            openViewer(id, 0);
            if (!isDesktopPlatform()) {
                toast("AvatarHistory: open the Avatar history tab in this profile");
            }
        },
    });
    registerMenuAction({
        target: "user",
        label: "Remember current avatar",
        priority: 20,
        visible(ctx) { return userIdFromMenu(ctx) != null; },
        onPress(ctx) {
            const id = userIdFromMenu(ctx);
            if (id) rememberUser(id);
        },
    });
    registerMenuAction({
        target: "user",
        label: "Track avatar changes",
        priority: 19,
        visible(ctx) {
            const id = userIdFromMenu(ctx);
            if (!id || isSelfMenu(ctx, id) || trackedSet.has(id)) return false;
            return !(settings.trackFriends && friendIds.has(id));
        },
        onPress(ctx) {
            const id = userIdFromMenu(ctx);
            if (!id) return;
            setTracked(id, true);
            rememberUser(id);
            toast("Tracking avatar changes");
        },
    });
    registerMenuAction({
        target: "user",
        label: "Stop tracking avatar changes",
        priority: 19,
        visible(ctx) {
            const id = userIdFromMenu(ctx);
            if (!id || isSelfMenu(ctx, id) || !trackedSet.has(id)) return false;
            return !(settings.trackFriends && friendIds.has(id));
        },
        onPress(ctx) {
            const id = userIdFromMenu(ctx);
            if (!id) return;
            setTracked(id, false);
            toast("Stopped tracking avatar changes");
        },
    });
    registerMenuAction({
        target: "user",
        label: "Sync recent avatars from Discord",
        priority: 18,
        visible(ctx) {
            const id = userIdFromMenu(ctx);
            return id != null && isSelfMenu(ctx, id);
        },
        onPress() {
            if (!settings.trackSelf) {
                toast("Self tracking is disabled");
                return;
            }
            pullRecentFromServer()
                .then(added => toast(added ? `AvatarHistory: ${added} avatar(s) restored` : "AvatarHistory: nothing new"))
                .catch(() => toast("AvatarHistory: failed to sync recent avatars"));
        },
    });
    registerMenuAction({
        target: "user",
        label: "Reset avatar history (all users)",
        danger: true,
        priority: 17,
        visible(ctx) {
            const id = userIdFromMenu(ctx);
            return id != null && isSelfMenu(ctx, id);
        },
        onPress() {
            chooseDialog({
                title: "Reset avatar history",
                message: "This erases the history of every user. It cannot be undone.",
                options: [{ label: "Reset", danger: true }, { label: "Cancel" }],
            }).then(picked => {
                if (picked !== 0) return;
                for (const key of Object.keys(state.users)) delete state.users[key];
                trackedSet.clear();
                state.tracked = [];
                viewers.clear();
                historyPanelUser = null;
                try { historyPanel?.update?.(null); } catch { /* noop */ }
                markDirty();
                try { profileTab?.update?.(); } catch { /* noop */ }
                toast("AvatarHistory: history cleared");
            }).catch(err => logWarn("Reset confirmation failed", err));
        },
    });

    if (phoenix.ui && typeof phoenix.ui.addProfileTab === "function") {
        profileTab = phoenix.ui.addProfileTab({
            title: "Avatar history",
            priority: 50,
            render(ctx) {
                const userId = ctx?.userId;
                if (!userId || !USER_ID_RE.test(userId)) {
                    return [{ type: "text", text: "No user selected." }];
                }
                const { recs, index, rec: selected } = viewerState(userId);
                if (!recs.length) {
                    return [{ type: "text", title: "Avatar history", text: "No avatars recorded yet." }];
                }
                const blocks = [{
                    type: "text",
                    title: "Avatar history",
                    text: `${recs.length} avatar${recs.length === 1 ? "" : "s"} recorded`,
                }];

                // Lightbox: the selected record shown large (mobile renders the
                // entry avatar/images; desktop renders the same data as text
                // plus working Previous/Next/Copy/Delete/Close buttons).
                if (selected) {
                    const large = avatarUrl(userId, selected, 1024);
                    blocks.push({
                        type: "entry",
                        avatar: avatarUrl(userId, selected, 512),
                        images: [large],
                        title: `${index + 1} / ${recs.length} · ${formatDate(selected.timestamp)}`,
                        subtitle: `${selected.hash}${selected.avatarId ? " · archived" : ""}`,
                        text: selected.format.toUpperCase(),
                        actions: [
                            { label: "Previous", onPress() { stepViewer(userId, -1); } },
                            { label: "Next", onPress() { stepViewer(userId, 1); } },
                            {
                                label: "Copy URL",
                                onPress() {
                                    copyText(large, "Avatar URL copied", "Failed to copy avatar URL");
                                },
                            },
                            {
                                label: "Delete",
                                danger: true,
                                onPress() { confirmDeleteRecord(userId, selected.hash); },
                            },
                            { label: "Close", onPress() { closeViewer(userId); } },
                        ],
                    });
                } else {
                    blocks.push({
                        type: "buttons",
                        buttons: [
                            { label: "Open lightbox", primary: true, onPress() { openViewer(userId, 0); } },
                        ],
                    });
                }

                // Rail: one selectable thumbnail/card per record.
                blocks.push({
                    type: "text",
                    title: "Rail",
                    text: `${recs.length} thumbnail${recs.length === 1 ? "" : "s"}`,
                });
                for (let i = 0; i < recs.length; i++) {
                    const rec = recs[i];
                    const url = avatarUrl(userId, rec, 256);
                    const active = selected != null && sameHash(rec.hash, selected.hash);
                    blocks.push({
                        type: "entry",
                        avatar: avatarUrl(userId, rec, 128),
                        title: `${i + 1}. ${formatDate(rec.timestamp)}`,
                        subtitle: `${rec.hash}${rec.avatarId ? " · archived" : ""}`,
                        text: active ? `● selected · ${rec.format.toUpperCase()}` : rec.format.toUpperCase(),
                        actions: [
                            {
                                label: active ? "Viewing" : "Open",
                                onPress() { openViewer(userId, i); },
                            },
                            {
                                label: "Copy URL",
                                onPress() {
                                    copyText(avatarUrl(userId, rec, 1024), "Avatar URL copied", "Failed to copy avatar URL");
                                },
                            },
                            {
                                label: "Delete",
                                danger: true,
                                onPress() { confirmDeleteRecord(userId, rec.hash); },
                            },
                        ],
                    });
                }
                return blocks;
            },
        });
        if (profileTab) uiRemovers.push(profileTab);
    }
}

function watchGateway(name, handler) {
    try {
        const sig = phoenix.gateway && phoenix.gateway[name];
        if (!sig) return false;
        phoenix.on(sig, payload => {
            if (!settings.gatewaySync) return;
            try { handler(payload); } catch (err) { logWarn(`gateway ${name} failed`, err); }
        });
        return true;
    } catch (err) {
        logWarn(`gateway ${name} registration failed`, err);
        return false;
    }
}

function registerGateway() {
    watchGateway("ready", payload => {
        const user = payload?.user;
        if (user && typeof user.id === "string" && USER_ID_RE.test(user.id)) {
            selfId = user.id;
            recordFromUser(user);
        }
    });
    watchGateway("userUpdate", payload => {
        const user = payload?.user ?? payload;
        if (user && typeof user.id === "string" && USER_ID_RE.test(user.id)) {
            if (user.id === (phoenix.here?.()?.userId ?? selfId)) selfId = user.id;
            recordFromUser(user);
        }
    });
    watchGateway("messageCreate", payload => {
        if (payload?.author) recordFromUser(payload.author);
    });
    watchGateway("guildMemberUpdate", payload => {
        recordFromUser(payload?.user ?? payload?.member?.user);
    });
    watchGateway("guildMembersChunk", payload => {
        const members = Array.isArray(payload?.members) ? payload.members : null;
        if (!members) return;
        for (const member of members) recordFromUser(member?.user ?? member);
    });
    for (const name of ["presenceUpdate", "presenceUpdates"]) {
        watchGateway(name, payload => {
            const updates = Array.isArray(payload?.updates) ? payload.updates : null;
            if (updates) {
                for (const update of updates) recordFromUser(update?.user);
            } else {
                recordFromUser(payload?.user ?? payload);
            }
        });
    }
}

function wakePoll() {
    reschedulePoll = true;
}

async function pollLoop() {
    while (!stopped) {
        reschedulePoll = false;
        const seconds = Math.min(1800, Math.max(30, Number(settings.pollIntervalSeconds) || 300));
        const end = Date.now() + seconds * 1000;
        // Chunked sleep so a setting change wakes the loop within a second.
        while (!stopped && !reschedulePoll && Date.now() < end) {
            await phoenix.sleep(Math.min(1000, Math.max(50, end - Date.now())));
        }
        if (stopped) break;
        if (reschedulePoll) continue;
        if (settings.pollTracked) {
            try { await sweep(); } catch (err) { logWarn("Sweep failed", err); }
        }
    }
}

async function flushLoop() {
    while (!stopped) {
        await phoenix.sleep(FLUSH_INTERVAL_MS);
        if (stopped) break;
        flushState();
    }
}

async function bootstrap() {
    // At launch Phoenix can still be before its first API request; walk to
    // READY/first request instead of waiting a full poll interval.
    for (let attempt = 0; attempt < 15 && !stopped && !await ensureSelf(); attempt++) {
        await phoenix.sleep(1000);
    }
    // `discord.me()` can answer from cache before the app's first HTTP request;
    // wait for a real GET before pulling recents or sweeping.
    for (let attempt = 0; attempt < 15 && !stopped; attempt++) {
        try {
            await apiGet("/users/@me");
            break;
        } catch (err) {
            if (!isSessionPendingError(err)) {
                logDebug("Startup API check failed: " + err);
                break;
            }
            await phoenix.sleep(1000);
        }
    }
    if (stopped) return;
    await refreshFriends(true);
    if (settings.trackSelf) await pullRecentFromServer();
    if (settings.pollTracked) await sweep();
}

if (typeof phoenix.onUnload === "function") {
    phoenix.onUnload(() => {
        stopped = true;
        flushState();
        for (const remove of [...uiRemovers, ...menuRemovers]) {
            try { remove(); } catch { /* noop */ }
        }
    });
}

registerUi();
registerGateway();

bootstrap().catch(err => logWarn("AvatarHistory bootstrap failed", err));
pollLoop().catch(err => logWarn("AvatarHistory poll loop failed", err));
flushLoop().catch(err => logWarn("AvatarHistory flush loop failed", err));
