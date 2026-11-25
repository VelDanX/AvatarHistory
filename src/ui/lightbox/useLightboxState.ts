/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { useCallback, useEffect, useRef, useState } from "@webpack/common";

import { useHistory } from "../../store";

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
    const [index, setIndex] = useState(initialIndex);
    const recs = useHistory(userId);
    const recCount = recs.length;
    const rec = recs[index] ?? recs[0];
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

    const go = useCallback((dir: number) => {
        setIndex(i => (recCount ? (i + dir + recCount) % recCount : 0));
    }, [recCount]);

    // Focus the key sink and wire up the global Esc/arrow consumers.
    useEffect(() => {
        const el = keySinkRef.current;
        if (el) el.focus();

        const onKeyDown = (e: KeyboardEvent): void => {
            if (e.key === "Escape") onClose();
            else if (e.key === "ArrowLeft" || e.key === "ArrowRight") go(e.key === "ArrowLeft" ? -1 : 1);
        };
        window.addEventListener("keydown", onKeyDown);

        return () => window.removeEventListener("keydown", onKeyDown);
    }, [go, onClose]);

    // Close when history becomes empty; clamp an out-of-range index.
    useEffect(() => {
        if (!recCount) {
            onClose();
            return;
        }
        setIndex(i => (i > recCount - 1 ? recCount - 1 : i));
    }, [recCount, onClose]);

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
