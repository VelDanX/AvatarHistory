/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { useCallback, useEffect, useRef, useState } from "@webpack/common";

import { sameHash, useHistory } from "../../store";

/** Minimum distance from the screen edge before a click navigates the lightbox. */
const CLICK_ZONE_MARGIN = 180;

/** Returns the previous/next direction for a blank stage-edge click, or 0 for
 *  the centre/backdrop areas. Kept pure so the backdrop can navigate and close
 *  from the same click instead of navigating on pointerdown and closing on click. */
export function edgeNavigationAt(clientX: number, clientY: number, width: number, height: number): -1 | 0 | 1 {
    if (clientY < height * 0.2 || clientY > height - 190) return 0;
    const half = width / 2;
    if (clientX < half - CLICK_ZONE_MARGIN) return -1;
    if (clientX > half + CLICK_ZONE_MARGIN) return 1;
    return 0;
}

/** Current index, records, shared refs, and the global Esc/arrow subscriptions. */
export function useLightboxState(userId: string, initialIndex: number, onClose: () => void) {
    const recs = useHistory(userId);
    // Selection follows the avatar, not its numeric slot: a new record arriving
    // while the lightbox is open must not silently swap the picture under the
    // cursor (or make a confirmation apply to a different one).
    const [selectedHash, setSelectedHash] = useState<string | null>(() => recs[initialIndex]?.hash ?? null);
    const recCount = recs.length;
    const selectedIndex = recs.findIndex(r => selectedHash != null && sameHash(r.hash, selectedHash));
    const lastValidIndexRef = useRef(initialIndex);
    const fallbackIndex = Math.max(0, Math.min(lastValidIndexRef.current, recCount - 1));
    const index = selectedIndex === -1 ? fallbackIndex : selectedIndex;
    const rec = recs[index];

    useEffect(() => {
        if (selectedIndex !== -1) lastValidIndexRef.current = selectedIndex;
    }, [selectedIndex]);

    const recRef = useRef(rec);
    recRef.current = rec;

    const railRef = useRef<HTMLDivElement | null>(null);
    const activeRef = useRef<HTMLImageElement | null>(null);
    const keySinkRef = useRef<HTMLDivElement | null>(null);
    const touchX = useRef<number | null>(null);

    // Stable so the rail can hand the active thumbnail up without re-attaching
    // the ref each render.
    const registerActiveRef = useCallback((el: HTMLImageElement | null): void => {
        activeRef.current = el;
    }, []);

    const setIndex = useCallback((nextIndex: number): void => {
        const target = recs[nextIndex];
        if (target) setSelectedHash(target.hash);
    }, [recs]);

    const go = useCallback((dir: number) => {
        if (!recCount) return;
        const currentIndex = selectedIndex === -1 ? fallbackIndex : selectedIndex;
        const next = recs[(currentIndex + dir + recCount) % recCount];
        if (next) setSelectedHash(next.hash);
    }, [fallbackIndex, recCount, recs, selectedIndex]);

    // Focus the key sink and wire up the global Esc/arrow consumers.
    useEffect(() => {
        const el = keySinkRef.current;
        if (el) el.focus();

        const onKeyDown = (e: KeyboardEvent): void => {
            // A context menu owns Escape/arrows while it is open; do not close
            // or switch the lightbox underneath it. Do not check defaultPrevented:
            // Discord's own window listeners mark Escape handled before ours runs,
            // which previously swallowed the close key entirely.
            if (document.querySelector(".vc-avh-lb-menu")) return;
            if (e.key === "Escape") onClose();
            else if (e.key === "ArrowLeft" || e.key === "ArrowRight") go(e.key === "ArrowLeft" ? -1 : 1);
        };
        window.addEventListener("keydown", onKeyDown);

        return () => window.removeEventListener("keydown", onKeyDown);
    }, [go, onClose]);

    // Close when history becomes empty; move to a neighbouring record if the
    // selected one was deleted.
    useEffect(() => {
        if (!recCount) {
            onClose();
            return;
        }
        if (selectedIndex !== -1) return;
        const fallback = recs[Math.min(lastValidIndexRef.current, recCount - 1)];
        if (fallback) setSelectedHash(fallback.hash);
    }, [recCount, recs, selectedIndex, onClose]);

    // Keep the active thumbnail scrolled into the middle of the rail.
    useEffect(() => {
        const el = activeRef.current;
        const rail = railRef.current;
        if (!el || !rail) return;
        rail.scrollTo({
            left: el.offsetLeft - rail.clientWidth / 2 + el.clientWidth / 2,
            behavior: "smooth"
        });
    }, [index]);

    return {
        recs,
        rec,
        recCount,
        index,
        setIndex,
        go,
        recRef,
        railRef,
        activeRef,
        keySinkRef,
        touchX,
        registerActiveRef,
    };
}
