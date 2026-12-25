/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { useCallback, useEffect, useReducer, useRef, useState } from "@webpack/common";

import { AvatarRecord, history, subscribeHistory, useHistory } from "../../store";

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

export interface LightboxItem {
    userId: string;
    rec: AvatarRecord;
}

export type LightboxSource = { kind: "user"; userId: string; } | { kind: "gallery"; };

export function lightboxItemKey(item: Pick<LightboxItem, "userId" | "rec">): string {
    return `${item.userId}:${item.rec.hash.toLowerCase()}`;
}

export function galleryLightboxItems(): LightboxItem[] {
    const items: LightboxItem[] = [];
    for (const [userId, entry] of Object.entries(history)) {
        for (const rec of entry.records) items.push({ userId, rec });
    }
    return items.sort((a, b) => b.rec.timestamp - a.rec.timestamp);
}

/** Current index, items, shared refs, and the global Esc/arrow subscriptions. */
export function useLightboxState(
    source: LightboxSource,
    initialIndex: number,
    initialKey: string | null,
    onClose: () => void
) {
    const [, force] = useReducer((x: number) => x + 1, 0);
    useEffect(() => source.kind === "gallery" ? subscribeHistory(force) : undefined, [source.kind]);

    const userRecords = useHistory(source.kind === "user" ? source.userId : "");
    const items: LightboxItem[] = source.kind === "gallery"
        ? galleryLightboxItems()
        : userRecords.map(rec => ({ userId: source.userId, rec }));

    // Selection follows the avatar, not its numeric slot: a new record arriving
    // while the lightbox is open must not silently swap the picture under the
    // cursor (or make a confirmation apply to a different one).
    const [selectedKey, setSelectedKey] = useState<string | null>(() => {
        if (initialKey) return initialKey;
        const item = items[initialIndex];
        return item ? lightboxItemKey(item) : null;
    });
    const recCount = items.length;
    const selectedIndex = items.findIndex(item => selectedKey != null && lightboxItemKey(item) === selectedKey);
    const lastValidIndexRef = useRef(initialIndex);
    const fallbackIndex = Math.max(0, Math.min(lastValidIndexRef.current, recCount - 1));
    const index = selectedIndex === -1 ? fallbackIndex : selectedIndex;
    const item = items[index];
    const rec = item?.rec;

    useEffect(() => {
        if (selectedIndex !== -1) lastValidIndexRef.current = selectedIndex;
    }, [selectedIndex]);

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
        const target = items[nextIndex];
        if (target) setSelectedKey(lightboxItemKey(target));
    }, [items]);

    const go = useCallback((dir: number) => {
        if (!recCount) return;
        const currentIndex = selectedIndex === -1 ? fallbackIndex : selectedIndex;
        const next = items[(currentIndex + dir + recCount) % recCount];
        if (next) setSelectedKey(lightboxItemKey(next));
    }, [fallbackIndex, items, recCount, selectedIndex]);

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
        const fallback = items[Math.min(lastValidIndexRef.current, recCount - 1)];
        if (fallback) setSelectedKey(lightboxItemKey(fallback));
    }, [items, recCount, selectedIndex, onClose]);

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
        items,
        item,
        rec,
        userId: item?.userId ?? (source.kind === "user" ? source.userId : ""),
        recCount,
        index,
        setIndex,
        go,
        railRef,
        activeRef,
        keySinkRef,
        touchX,
        registerActiveRef,
    };
}
