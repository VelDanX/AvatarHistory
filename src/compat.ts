/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Small host-detection helpers shared by the DOM/performance integrations.
 * Keeping these checks in one place makes it explicit which parts of the
 * plugin need a browser/webview host (Equicord today) and which ones only
 * need a generic JavaScript runtime (relevant for a Sunbird/Discord Phoenix
 * port, where `document`/`MutationObserver`/`performance` are not present).
 */

export function hasDomSnapshot(): boolean {
    return typeof document !== "undefined" && typeof Element !== "undefined";
}

export function canUseDomSniffer(): boolean {
    return hasDomSnapshot()
        && typeof MutationObserver !== "undefined"
        && typeof requestAnimationFrame === "function";
}

export function canObserveResourceTiming(): boolean {
    return typeof performance !== "undefined"
        && typeof performance.getEntriesByType === "function";
}

/** Millisecond clock matching PerformanceResourceTiming.startTime when possible. */
export function monotonicNow(): number {
    if (typeof performance !== "undefined" && typeof performance.now === "function") {
        return performance.now();
    }
    return Date.now();
}

export function requestFrame(callback: (time: number) => void): number {
    if (typeof requestAnimationFrame === "function") return requestAnimationFrame(callback);
    return setTimeout(() => callback(Date.now()), 16) as unknown as number;
}

export function cancelFrame(handle: number): void {
    if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(handle);
    else clearTimeout(handle as unknown as ReturnType<typeof setTimeout>);
}
