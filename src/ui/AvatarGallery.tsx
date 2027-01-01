/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { useSettings } from "@api/Settings";
import { CheckmarkLargeBoldIcon } from "@components/Icons";
import { classNameFactory } from "@utils/css";
import { Logger } from "@utils/Logger";
import { moment, showToast, useEffect, useMemo, useReducer, useRef, UserStore, useState } from "@webpack/common";

import { AvatarRecord, cachedBlobBytes, cachedBlobCount, history, removeRecords, subscribeBlobCache, useHistoryRevision } from "../store";
import { forgetAvatarEvidence } from "../tracking";
import { downloadAvatar, downloadAvatarsArchive } from "./lightbox/actions";
import { openAvatarGalleryLightbox } from "./lightbox/Lightbox";
import { mountOverlay, OverlayHandle, pushEscapeHandler } from "./overlay";
import { THUMB_SIZES, useAvatarImage } from "./useAvatarImage";

const cl = classNameFactory("vc-avh-");
const log = new Logger("AvatarHistory");
const SETTINGS_PATHS = ["plugins.AvatarHistory.*"] satisfies NonNullable<Parameters<typeof useSettings>[0]>;

interface GalleryEntry {
    key: string;
    userId: string;
    rec: AvatarRecord;
}

function keyOf(userId: string, rec: AvatarRecord): string {
    return `${userId}:${rec.hash.toLowerCase()}`;
}

function formatMb(bytes: number): string {
    return (bytes / (1024 * 1024)).toFixed(bytes >= 100 * 1024 * 1024 ? 0 : 1);
}

function nameOf(userId: string): string {
    const me = UserStore.getCurrentUser();
    const user = UserStore.getUser(userId) ?? (me?.id === userId ? me : undefined);
    return user?.globalName ?? user?.username ?? "Unknown user";
}

function totalRecordCount(): number {
    let count = 0;
    for (const entry of Object.values(history)) count += entry.records.length;
    return count;
}

function galleryEntries(): GalleryEntry[] {
    const entries: GalleryEntry[] = [];
    for (const [userId, entry] of Object.entries(history)) {
        for (const rec of entry.records) {
            entries.push({ key: keyOf(userId, rec), userId, rec });
        }
    }
    return entries.sort((a, b) => b.rec.timestamp - a.rec.timestamp);
}

function GalleryThumbImage({ userId, rec }: { userId: string; rec: AvatarRecord; }) {
    const { src, onLoad, onError } = useAvatarImage(userId, rec, THUMB_SIZES, {
        loadBlob: true,
        // Browsing the gallery must not start downloading every missing copy.
        repairMissing: false,
    });
    return (
        <img
            className={cl("gallery-thumb")}
            src={src}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            onLoad={onLoad}
            onError={onError}
        />
    );
}

/** Mounts the image only once its tile nears the viewport: a lazy `<img>`
 *  fetched long after mount would issue its CDN request outside the
 *  `markOwnRequest` window, so the resource sweep could mistake that old
 *  avatar for a live sighting. */
function GalleryThumb({ userId, rec }: { userId: string; rec: AvatarRecord; }) {
    const holderRef = useRef<HTMLSpanElement | null>(null);
    const [visible, setVisible] = useState(false);

    useEffect(() => {
        if (visible) return;
        const el = holderRef.current;
        if (!el || typeof IntersectionObserver === "undefined") {
            setVisible(true);
            return;
        }
        const io = new IntersectionObserver(entries => {
            if (entries.some(entry => entry.isIntersecting)) {
                setVisible(true);
                io.disconnect();
            }
        }, { rootMargin: "200px" });
        io.observe(el);
        return () => io.disconnect();
    }, [visible]);

    return (
        <span ref={holderRef} className={cl("gallery-thumb-wrap")}>
            {visible ? <GalleryThumbImage userId={userId} rec={rec} /> : null}
        </span>
    );
}

function StorageSummary({ compact = false }: { compact?: boolean; }) {
    const store = useSettings(SETTINGS_PATHS);
    const [, force] = useReducer(x => x + 1, 0);
    const historyRevision = useHistoryRevision();

    useEffect(() => {
        const unsubscribeCache = subscribeBlobCache(force);
        return () => unsubscribeCache();
    }, []);

    const entryCount = useMemo(totalRecordCount, [historyRevision]);
    const copies = cachedBlobCount();
    const used = cachedBlobBytes();
    const budgetMb = Number(store.plugins.AvatarHistory.cacheBudgetMegabytes);
    const budgetValid = Number.isFinite(budgetMb) && budgetMb > 0;
    const budget = budgetValid ? budgetMb * 1024 * 1024 : 0;
    const overBudget = budgetValid && used > budget;
    const pct = budgetValid ? Math.min(100, Math.max(0, (used / budget) * 100)) : 0;

    return (
        <div className={cl("gallery-storage")}>
            <div className={cl("gallery-storage-row")}>
                <span className={cl("gallery-storage-main")}>
                    Storage: <strong>{formatMb(used)} MB</strong>
                    {budgetValid ? <> of <strong>{budgetMb} MB</strong> ({Math.round(pct)}%)</> : null}
                </span>
                {!compact && (
                    <span className={cl("gallery-storage-meta")}>
                        {copies} local cop{copies === 1 ? "y" : "ies"} · {entryCount} record{entryCount === 1 ? "" : "s"}
                    </span>
                )}
            </div>
            <div className={cl("storage-bar")}>
                <div
                    className={cl("storage-bar-fill", overBudget && "over")}
                    style={{ width: `${pct}%` }}
                />
            </div>
        </div>
    );
}

let gallerySelection = new Set<string>();
const gallerySelectionListeners = new Set<() => void>();

function updateGallerySelection(next: Set<string>): void {
    gallerySelection = next;
    for (const listener of [...gallerySelectionListeners]) listener();
}

function useGallerySelection(): Set<string> {
    const [, force] = useReducer(x => x + 1, 0);
    useEffect(() => {
        gallerySelectionListeners.add(force);
        return () => { gallerySelectionListeners.delete(force); };
    }, []);
    return gallerySelection;
}

const GALLERY_PAGE_SIZE = 36;

function GalleryContent({
    modal = false,
    viewable = false,
    paged = false,
    onClose
}: {
    modal?: boolean;
    viewable?: boolean;
    paged?: boolean;
    onClose?(): void;
}) {
    useSettings(SETTINGS_PATHS);
    const [, force] = useReducer(x => x + 1, 0);
    const selected = useGallerySelection();
    const historyRevision = useHistoryRevision();

    useEffect(() => {
        const unsubscribeCache = subscribeBlobCache(force);
        return () => unsubscribeCache();
    }, []);

    const entries = useMemo(galleryEntries, [historyRevision]);
    const selectedEntries = entries.filter(entry => selected.has(entry.key));
    const allSelected = entries.length > 0 && selectedEntries.length === entries.length;
    const [page, setPage] = useState(0);
    const [confirmDelete, setConfirmDelete] = useState(false);
    const pageCount = Math.max(1, Math.ceil(entries.length / GALLERY_PAGE_SIZE));
    const safePage = Math.max(0, Math.min(page, pageCount - 1));
    useEffect(() => {
        if (page !== safePage) setPage(safePage);
    }, [page, safePage]);
    const pageStart = paged ? safePage * GALLERY_PAGE_SIZE : 0;
    const visibleEntries = paged ? entries.slice(pageStart, pageStart + GALLERY_PAGE_SIZE) : entries;

    const toggle = (key: string): void => {
        const next = new Set(selected);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        updateGallerySelection(next);
    };

    const deleteSelected = async (): Promise<void> => {
        const targets = entries.filter(entry => selected.has(entry.key));
        if (!targets.length) return;
        setConfirmDelete(false);
        try {
            const deleted = await removeRecords(targets);
            if (deleted) updateGallerySelection(new Set());
            for (const { userId, rec } of targets) forgetAvatarEvidence(userId, rec.hash);
            const failed = targets.length - deleted;
            if (deleted) showToast({ text: `Deleted ${deleted} avatar${deleted === 1 ? "" : "s"}`, variant: "success" });
            if (failed) showToast({ text: "Failed to delete some avatars", variant: "critical" });
        } catch (e) {
            log.warn("Failed to delete avatar records", e);
            showToast({ text: "Failed to delete some avatars", variant: "critical" });
        }
    };

    const confirmDeleteSelected = (): void => {
        const count = selectedEntries.length;
        if (!count) return;
        setConfirmDelete(true);
    };

    const downloadSelected = async (): Promise<void> => {
        const targets = entries.filter(entry => selected.has(entry.key));
        if (!targets.length) return;
        if (targets.length === 1) {
            await downloadAvatar(targets[0].userId, targets[0].rec);
            return;
        }
        await downloadAvatarsArchive(targets);
    };

    return (
        <div className={cl("gallery-content", modal && "gallery-content-modal")}>
            <div className={cl("gallery-header")}>
                <div className={cl("gallery-header-title")}>
                    <span className={cl("gallery-title")}>Avatar gallery</span>
                    <span className={cl("gallery-count")}>
                        <span aria-hidden="true">·</span>{entries.length}
                    </span>
                </div>
                <div className={cl("gallery-header-actions")}>
                    {paged && entries.length > 0 && (
                        <div className={cl("gallery-pager")}>
                            {pageCount > 1 && (
                                <button
                                    type="button"
                                    className={cl("gallery-btn")}
                                    disabled={safePage <= 0}
                                    onClick={() => setPage(p => Math.max(0, p - 1))}
                                >
                                    Previous
                                </button>
                            )}
                            <span className={cl("gallery-range")}>
                                {pageStart + 1}–{pageStart + visibleEntries.length} of {entries.length}
                            </span>
                            {pageCount > 1 && (
                                <button
                                    type="button"
                                    className={cl("gallery-btn")}
                                    disabled={safePage >= pageCount - 1}
                                    onClick={() => setPage(p => Math.min(pageCount - 1, p + 1))}
                                >
                                    Next
                                </button>
                            )}
                        </div>
                    )}
                    {modal ? (
                        <button type="button" className={cl("gallery-btn")} onClick={() => onClose?.()}>
                            Close
                        </button>
                    ) : (
                        <button type="button" className={cl("gallery-btn")} onClick={() => openAvatarGalleryModal()}>
                            Open gallery
                        </button>
                    )}
                </div>
            </div>

            <StorageSummary />

            {entries.length === 0 ? (
                <div className={cl("gallery-empty")}>No avatar records yet</div>
            ) : (
                <div className={cl("gallery-scroll", modal && "gallery-scroll-modal")}>
                    <div className={cl("gallery-grid")}>
                        {visibleEntries.map(({ key, userId, rec }) => {
                            const isSelected = selected.has(key);
                            const title = `${nameOf(userId)} — ${moment(rec.timestamp).format("D MMM YYYY H:mm")}`;
                            return (
                                <div
                                    key={key}
                                    className={cl("gallery-tile", isSelected && "selected")}
                                >
                                    <button
                                        type="button"
                                        className={cl("gallery-open")}
                                        title={title}
                                        aria-label={viewable ? `View ${title}` : title}
                                        onClick={() => {
                                            if (!viewable) {
                                                toggle(key);
                                                return;
                                            }
                                            // The gallery is its own overlay root; close it so
                                            // the viewer (lower z-index) is not left behind it.
                                            if (modal && onClose) onClose();
                                            openAvatarGalleryLightbox(key);
                                        }}
                                    >
                                        <GalleryThumb userId={userId} rec={rec} />
                                    </button>
                                    <button
                                        type="button"
                                        className={cl("gallery-check")}
                                        aria-label={isSelected ? "Clear selection" : "Select avatar"}
                                        aria-pressed={isSelected}
                                        onClick={e => {
                                            e.stopPropagation();
                                            toggle(key);
                                        }}
                                    >
                                        <span aria-hidden="true">
                                            {isSelected && <CheckmarkLargeBoldIcon width={14} height={14} />}
                                        </span>
                                    </button>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            <div className={cl("gallery-toolbar")}>
                <button
                    type="button"
                    className={cl("gallery-btn")}
                    disabled={!entries.length || allSelected}
                    onClick={() => updateGallerySelection(new Set(entries.map(entry => entry.key)))}
                >
                    Select all
                </button>
                <button
                    type="button"
                    className={cl("gallery-btn")}
                    disabled={selectedEntries.length === 0}
                    onClick={() => void downloadSelected()}
                >
                    Download selected ({selectedEntries.length})
                </button>
                <button
                    type="button"
                    className={cl("gallery-btn")}
                    disabled={selectedEntries.length === 0}
                    onClick={() => updateGallerySelection(new Set())}
                >
                    Clear selection
                </button>
                <button
                    type="button"
                    className={cl("gallery-btn", "gallery-btn-danger")}
                    disabled={selectedEntries.length === 0}
                    onClick={confirmDeleteSelected}
                >
                    Delete selected ({selectedEntries.length})
                </button>
            </div>

            {confirmDelete && (
                <div className={cl("gallery-confirm")}>
                    <span className={cl("gallery-confirm-text")}>
                        Delete {selectedEntries.length} avatar record{selectedEntries.length === 1 ? "" : "s"} and local copies? This cannot be undone.
                    </span>
                    <button
                        type="button"
                        className={cl("gallery-btn")}
                        onClick={() => setConfirmDelete(false)}
                    >
                        Cancel
                    </button>
                    <button
                        type="button"
                        className={cl("gallery-btn", "gallery-btn-danger")}
                        onClick={() => void deleteSelected()}
                    >
                        Delete
                    </button>
                </div>
            )}
        </div>
    );
}

let activeGallery: OverlayHandle | null = null;

export function closeAvatarGalleryModal(): void {
    const handle = activeGallery;
    activeGallery = null;
    handle?.close();
}

export function openAvatarGalleryModal(): void {
    closeAvatarGalleryModal();
    let handle: OverlayHandle | null = null;
    handle = mountOverlay(close => (
        <AvatarGalleryModal
            onClose={() => {
                if (handle && activeGallery === handle) activeGallery = null;
                close();
            }}
        />
    ));
    activeGallery = handle;
}

function AvatarGalleryModal({ onClose }: { onClose(): void; }) {
    const closeRef = useRef(onClose);
    closeRef.current = onClose;
    const windowRef = useRef<HTMLDivElement | null>(null);
    useEffect(() => pushEscapeHandler(() => {
        closeRef.current();
        return true;
    }), []);

    // Dialog semantics for the overlay: focus moves into the window, Tab stays
    // inside it, and closing returns focus to whatever opened it.
    useEffect(() => {
        const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const win = windowRef.current;
        const focusables = (): HTMLElement[] => {
            if (!win) return [];
            return Array.from(win.querySelectorAll<HTMLElement>(
                'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
            )).filter(el => el.offsetParent !== null);
        };
        win?.focus();
        const onKeyDown = (e: KeyboardEvent): void => {
            if (e.key !== "Tab") return;
            const list = focusables();
            if (!list.length) {
                e.preventDefault();
                win?.focus();
                return;
            }
            const first = list[0];
            const last = list[list.length - 1];
            const active = document.activeElement as HTMLElement | null;
            const outside = !win || !active || active === win || !win.contains(active);
            if (e.shiftKey) {
                if (active === first || outside) {
                    e.preventDefault();
                    last.focus();
                }
            } else if (active === last || outside) {
                e.preventDefault();
                first.focus();
            }
        };
        document.addEventListener("keydown", onKeyDown);
        return () => {
            document.removeEventListener("keydown", onKeyDown);
            if (previous?.isConnected) {
                try {
                    previous.focus({ preventScroll: true });
                } catch { }
            }
        };
    }, []);

    return (
        <div
            className={cl("gallery-backdrop")}
            onClick={e => {
                if (e.target === e.currentTarget) onClose();
            }}
        >
            <div
                ref={windowRef}
                className={cl("gallery-window")}
                role="dialog"
                aria-modal="true"
                aria-label="Avatar gallery"
                tabIndex={-1}
            >
                <GalleryContent modal viewable onClose={onClose} />
            </div>
        </div>
    );
}

export function AvatarGallerySection({ viewable = false, paged = false }: { viewable?: boolean; paged?: boolean; }) {
    return (
        <div className={cl("gallery-section")}>
            <GalleryContent viewable={viewable} paged={paged} />
        </div>
    );
}
