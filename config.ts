/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/** Max size of a single cached avatar blob (per-avatar limit). */
export const BLOB_BUDGET_BYTES = 10 * 1024 * 1024;

/** Default total budget for locally cached avatar copies. */
export const DEFAULT_BLOB_CACHE_BUDGET_MB = 512;
export const MIN_BLOB_CACHE_BUDGET_MB = 32;
export const MAX_BLOB_CACHE_BUDGET_MB = 4096;

/** Default number of avatar image downloads allowed at once. */
export const DEFAULT_BLOB_DOWNLOAD_CONCURRENCY = 3;
export const MIN_BLOB_DOWNLOAD_CONCURRENCY = 1;
export const MAX_BLOB_DOWNLOAD_CONCURRENCY = 8;

/** Default cache cap for recently viewed avatar paths. */
export const DEFAULT_OBJECT_URL_CACHE_LIMIT = 64;
export const MIN_OBJECT_URL_CACHE_LIMIT = 8;
export const MAX_OBJECT_URL_CACHE_LIMIT = 512;

/** CDN sizes the blob saver tries, best quality first. */
export const BLOB_FETCH_SIZES = [1024, 512, 256];

/** Import limits: a local file must not be able to exhaust memory or fill the
 *  history with an unbounded number of records. */
export const IMPORT_MAX_FILE_BYTES = 256 * 1024 * 1024;
export const IMPORT_MAX_USERS = 10_000;
export const IMPORT_MAX_RECORDS = 100_000;
/** Earliest timestamp accepted from an imported record. */
export const IMPORT_MIN_TIMESTAMP_MS = Date.UTC(2000, 0, 1);

/** Delay between users during startup backfill when CDN probing is available. */
export const GAP_FILL_STAGGER_MS = 300;

/** Background sweep pacing. */
export const DEFAULT_STAGGER_MS = 1_500;

/**
 * How long one user+hash attempt at recording a *new* avatar is remembered.
 * The gateway stream is chatty and `MESSAGE_CREATE` fires per message: a hash
 * whose CDN probe keeps refusing would otherwise turn every message from that
 * user into a fresh probe burst.
 */
export const AVATAR_ATTEMPT_TTL_MS = 5 * 60_000;
export const AVATAR_ATTEMPT_LIMIT = 2_000;

/** Re-check delay when the CDN rejects an avatar hash. */
export const CDN_RETRY_DELAY_MS = 10_000;

/** Records-only changes persist quickly; `lastSeenAt` alone churns on every
 *  message, so it flushes far less often. */
export const SEEN_FLUSH_INTERVAL_MS = 5_000;
export const LAST_SEEN_FLUSH_INTERVAL_MS = 60_000;

/** Poll interval defaults (minutes kept only for settings migration). */
export const DEFAULT_POLL_INTERVAL_MINUTES = 10;
export const DEFAULT_POLL_INTERVAL_SECONDS = 30;

export const MIN_POLL_INTERVAL_MS = 30_000;
export const MAX_POLL_INTERVAL_MS = 30 * 60_000;

/**
 * Floor for the Auto-mode REST sweep while the gateway stream is on. With
 * events delivering avatar changes as they happen, the sweep is a net under
 * what events miss, not the primary source.
 */
export const GATEWAY_POLL_MIN_INTERVAL_MS = 5 * 60_000;
