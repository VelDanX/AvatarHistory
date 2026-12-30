/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "@webpack/common";

import { AvatarRecord, history, subscribeHistory, useHistory } from "../../store";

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
    const [galleryRevision, force] = useReducer((x: number) => x + 1, 0);
    useEffect(() => source.kind === "gallery" ? subscribeHistory(force) : undefined, [source.kind]);

    const userRecords = useHistory(source.kind === "user" ? source.userId : "");
    const sourceUserId = source.kind === "user" ? source.userId : "";
    // The stable memo keeps the gallery item array (and its 200+ entries) from
    // being rebuilt on every render of the viewer — zoom, crop drag or the
    // selection changing re-render the lightbox itself. `galleryRevision`
    // changes only when the store's history notifies.
    const items: LightboxItem[] = useMemo(
        () => source.kind === "gallery"
            ? galleryLightboxItems()
            : userRecords.map(rec => ({ userId: sourceUserId, rec })),
        [source.kind, sourceUserId, userRecords, galleryRevision]
    );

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

    // Focus the key sink once on mount. Doing it in an effect keyed on `go`
    // refocused it on every navigation and stole focus from the rail.
    useEffect(() => {
        keySinkRef.current?.focus();
    }, []);

    const goRef = useRef(go);
    goRef.current = go;
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;

    // Global Esc/arrow consumers. Stable for the whole lifetime: the handler
    // reads the latest `go`/`onClose` through refs instead of re-subscribing
    // (and refocusing the key sink) on every index change.
    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent): void => {
            // A context menu or confirm bar owns Escape/arrows while open; do
            // not close, switch or confirm underneath it. Do not check
            // defaultPrevented: Discord's own window listeners mark Escape
            // handled before ours runs, which previously swallowed the close
            // key entirely.
            if (document.querySelector(".vc-avh-lb-menu, .vc-avh-lb-confirm")) return;
            if (e.key === "Escape") onCloseRef.current();
            else if (e.key === "ArrowLeft" || e.key === "ArrowRight") goRef.current(e.key === "ArrowLeft" ? -1 : 1);
        };
        window.addEventListener("keydown", onKeyDown);

        return () => window.removeEventListener("keydown", onKeyDown);
    }, []);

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
