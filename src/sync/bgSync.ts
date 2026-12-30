/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { log } from "@utils/Logger";

import { DEFAULT_STAGGER_MS } from "../config";

const QUICK_START_COUNT = 30;
const QUICK_START_STAGGER_MS = 300;

function sleep(ms: number): Promise<void> {
    return new Promise(r => setTimeout(r, ms));
}

function describeCheckError(e: unknown): string {
    if (e instanceof Error) return `${e.name}: ${e.message}`;
    const err = e as { status?: number; code?: number; message?: string; body?: unknown } | undefined;
    const parts = [
        err?.status != null ? `status=${err.status}` : undefined,
        err?.code != null ? `code=${err.code}` : undefined,
        err?.message ? `message=${err.message}` : undefined,
        err?.body != null ? `body=${JSON.stringify(err.body).slice(0, 120)}` : undefined
    ].filter(Boolean);
    return parts.length ? parts.join(" ") : JSON.stringify(e)?.slice(0, 120) ?? "unknown";
}

export class BackgroundSync {
    private timer: number | null = null;
    private sweeping = false;
    private stopped = false;
    private pausedUntil = 0;
    private avgCheckMs = 0;
    private lastSweepStartedAt = 0;
    private consecutiveErrorSweeps = 0;
    private errorBackoffMs = 0;

    constructor(
        private readonly ready: Promise<boolean>,
        private readonly getSweepIds: () => Promise<string[]>,
        private readonly checkUser: (userId: string) => Promise<boolean>,
        private readonly getIntervalMs: () => number,
        private readonly staggerMs = DEFAULT_STAGGER_MS
    ) {}

    public start(): void {
        if (this.timer != null) return;
        this.scheduleNext();

        this.ready.then(loaded => {
            if (!loaded || this.stopped) return;
            setTimeout(() => void this.sweep(QUICK_START_COUNT, QUICK_START_STAGGER_MS), 2000);
        });
    }

    public stop(): void {
        this.stopped = true;
        if (this.timer != null) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }

    /** Apply changed interval/gateway settings without waiting for the old timer. */
    public reschedule(): void {
        this.scheduleNext();
    }

    /** Pause the whole sweep (e.g. after a 429) instead of sleeping inside the loop. */
    public pause(durationMs: number): void {
        this.pausedUntil = Date.now() + durationMs;
        log.info(`Background sweep paused for ${Math.round(durationMs / 1000)}s`);
    }

    private scheduleNext(delayMs?: number, minimumDelayMs = 0): void {
        if (this.stopped) return;
        if (this.timer != null) clearTimeout(this.timer);
        const remaining = this.getIntervalMs()
            - (this.lastSweepStartedAt ? Date.now() - this.lastSweepStartedAt : 0);
        const pausedFor = Math.max(0, this.pausedUntil - Date.now() + 1000);
        this.timer = setTimeout(
            () => void this.sweep(),
            delayMs ?? Math.max(0, remaining, minimumDelayMs, pausedFor)
        );
    }

    private noteCheck(ms: number): void {
        this.avgCheckMs = this.avgCheckMs === 0 ? ms : Math.round(this.avgCheckMs * 0.7 + ms * 0.3);
    }

    private async sweep(sizeOverride?: number, staggerOverride?: number): Promise<void> {
        if (this.sweeping || this.stopped) return;
        const ready = await this.ready;
        if (this.stopped || this.sweeping) return;
        if (!ready) {
            // Storage failed to load. Keep the sweep chain alive so a later
            // retry/reload can pick it up instead of dying for the session.
            this.scheduleNext();
            return;
        }
        if (Date.now() < this.pausedUntil) {
            this.scheduleNext(Math.max(0, this.pausedUntil - Date.now()) + 1000);
            return;
        }
        const stagger = staggerOverride ?? this.staggerMs;
        this.sweeping = true;
        this.lastSweepStartedAt = Date.now();
        try {
            const ids = await this.getSweepIds();
            if (!ids.length) {
                this.consecutiveErrorSweeps = 0;
                this.errorBackoffMs = 0;
                log.info("Sweep: no users to check");
                return;
            }

            const intervalMs = this.getIntervalMs();
            const perUserMs = Math.max(1, stagger + this.avgCheckMs);
            const cap = Math.max(1, Math.floor(intervalMs / perUserMs));
            const size = Math.min(sizeOverride ?? cap, ids.length);
            log.info(`Sweep start: ${size}/${ids.length} users, interval=${Math.round(intervalMs / 1000)}s, stagger=${stagger}ms, cap=${cap}`);
            const startedAt = Date.now();
            let checked = 0;
            let errors = 0;
            let lastError = "";
            for (let i = 0; i < size; i++) {
                if (this.stopped) break;
                const id = ids[i];
                checked++;
                const checkStartedAt = Date.now();
                let checkCost = 0;
                try {
                    const abort = await this.checkUser(id);
                    checkCost = Date.now() - checkStartedAt;
                    if (abort) break;
                } catch (e) {
                    errors++;
                    lastError = describeCheckError(e);
                    if (this.stopped) break;
                    checkCost = Date.now() - checkStartedAt;
                    await sleep(stagger * 2);
                    continue;
                } finally {
                    if (checkCost) this.noteCheck(checkCost);
                }
                if (this.stopped) break;
                await sleep(stagger);
            }
            const verdict = `Sweep done: ${checked}/${size} checked, ${errors} error(s), ${Date.now() - startedAt}ms (check≈${this.avgCheckMs}ms)`;
            const tail = lastError ? `, last: ${lastError}` : "";
            log.info(this.stopped ? `${verdict} — interrupted${tail}` : verdict + tail);

            if (errors) {
                this.consecutiveErrorSweeps++;
                this.errorBackoffMs = Math.min(
                    5 * 60_000,
                    30_000 * 2 ** Math.min(this.consecutiveErrorSweeps - 1, 4)
                );
            } else {
                this.consecutiveErrorSweeps = 0;
                this.errorBackoffMs = 0;
            }
        } catch (e) {
            log.info("Background avatar sweep aborted", e);
        } finally {
            this.sweeping = false;
            this.scheduleNext(undefined, this.errorBackoffMs);
        }
    }
}
