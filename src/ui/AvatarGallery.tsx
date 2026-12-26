/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { useSettings } from "@api/Settings";
import { classNameFactory } from "@utils/css";
import { Logger } from "@utils/Logger";
import { Alerts, moment, openModal, showToast, useEffect, useReducer, useState, UserStore } from "@webpack/common";
import type { RenderModalProps } from "@vencord/discord-types";

import { AvatarRecord, cachedBlobBytes, cachedBlobCount, history, removeRecord, subscribeBlobCache, subscribeHistory } from "../store";
import { forgetAvatarEvidence } from "../tracking";
import { openAvatarGalleryLightbox } from "./lightbox/Lightbox";
import { downloadAvatar } from "./lightbox/actions";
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
    const user = UserStore.getUser(userId);
    return user?.globalName ?? user?.username ?? "Unknown user";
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

function GalleryThumb({ userId, rec }: { userId: string; rec: AvatarRecord; }) {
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

function StorageSummary({ compact = false }: { compact?: boolean; }) {
    const store = useSettings(SETTINGS_PATHS);
    const [, force] = useReducer(x => x + 1, 0);

    useEffect(() => {
        const unsubscribeHistory = subscribeHistory(force);
        const unsubscribeCache = subscribeBlobCache(force);
        return () => {
            unsubscribeHistory();
            unsubscribeCache();
        };
    }, []);

    const entries = galleryEntries();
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
                        {copies} local cop{copies === 1 ? "y" : "ies"} · {entries.length} record{entries.length === 1 ? "" : "s"}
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

    useEffect(() => {
        const unsubscribeHistory = subscribeHistory(force);
        const unsubscribeCache = subscribeBlobCache(force);
        return () => {
            unsubscribeHistory();
            unsubscribeCache();
        };
    }, []);

    const entries = galleryEntries();
    const selectedEntries = entries.filter(entry => selected.has(entry.key));
    const allSelected = entries.length > 0 && selectedEntries.length === entries.length;
    const [page, setPage] = useState(0);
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
        updateGallerySelection(new Set());
        let deleted = 0;
        let failed = 0;
        for (const { userId, rec } of targets) {
            try {
                if (await removeRecord(userId, rec)) {
                    forgetAvatarEvidence(userId, rec.hash);
                    deleted++;
                } else {
                    failed++;
                }
            } catch (e) {
                failed++;
                log.warn("Failed to delete avatar record", userId, rec.hash, e);
            }
        }
        if (deleted) showToast({ text: `Deleted ${deleted} avatar${deleted === 1 ? "" : "s"}`, variant: "success" });
        if (failed) showToast({ text: "Failed to delete some avatars", variant: "critical" });
    };

    const confirmDeleteSelected = (): void => {
        const count = selectedEntries.length;
        if (!count) return;
        Alerts.show({
            title: "Delete selected avatars?",
            body: `Delete ${count} avatar record${count === 1 ? "" : "s"} and their local copies? This cannot be undone.`,
            confirmText: "Delete",
            confirmColor: "danger",
            cancelText: "Cancel",
            onConfirm: () => void deleteSelected(),
        });
    };

    const downloadSelected = async (): Promise<void> => {
        const targets = entries.filter(entry => selected.has(entry.key));
        if (!targets.length) return;
        for (const { userId, rec } of targets) {
            await downloadAvatar(userId, rec);
        }
    };

    return (
        <div className={cl("gallery-content", modal && "gallery-content-modal")}>
            <div className={cl("gallery-header")}>
                <div className={cl("gallery-header-title")}>
                    <span className={cl("gallery-title")}>Avatar gallery</span>
                    <span className={cl("gallery-count")}>{entries.length}</span>
                    {paged && entries.length > 0 && (
                        <span className={cl("gallery-range")}>
                            {pageStart + 1}–{pageStart + visibleEntries.length} of {entries.length}
                        </span>
                    )}
                </div>
                {modal ? (
                    <button type="button" className={cl("gallery-btn")} onClick={() => onClose?.()}>
                        Close
                    </button>
                ) : (
                    <button type="button" className={cl("gallery-btn")} onClick={() => openAvatarGalleryModal()}>
                        Open window
                    </button>
                )}
            </div>

            <StorageSummary />

            {entries.length === 0 ? (
                <div className={cl("gallery-empty")}>No avatar records yet.</div>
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
                                            // Discord cannot stack a second modal reliably while the
                                            // gallery window is still mounted; close it first.
                                            if (modal && onClose) {
                                                onClose();
                                                window.setTimeout(() => openAvatarGalleryLightbox(key), 0);
                                            } else {
                                                openAvatarGalleryLightbox(key);
                                            }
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
                                        <span aria-hidden="true">{isSelected ? "✓" : ""}</span>
                                    </button>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            {paged && pageCount > 1 && (
                <div className={cl("gallery-pagination")}>
                    <button
                        type="button"
                        className={cl("gallery-btn")}
                        disabled={safePage <= 0}
                        onClick={() => setPage(p => Math.max(0, p - 1))}
                    >
                        Previous
                    </button>
                    <span className={cl("gallery-range")}>Page {safePage + 1} of {pageCount}</span>
                    <button
                        type="button"
                        className={cl("gallery-btn")}
                        disabled={safePage >= pageCount - 1}
                        onClick={() => setPage(p => Math.min(pageCount - 1, p + 1))}
                    >
                        Next
                    </button>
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
                    onClick={() => updateGallerySelection(new Set())}
                >
                    Clear selection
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
                    className={cl("gallery-btn", "gallery-btn-danger")}
                    disabled={selectedEntries.length === 0}
                    onClick={confirmDeleteSelected}
                >
                    Delete selected ({selectedEntries.length})
                </button>
            </div>
        </div>
    );
}

let activeGalleryCloser: (() => void) | null = null;

export function closeAvatarGalleryModal(): void {
    const close = activeGalleryCloser;
    activeGalleryCloser = null;
    close?.();
}

export function openAvatarGalleryModal(): void {
    closeAvatarGalleryModal();
    openModal(modalProps => <AvatarGalleryModal modalProps={modalProps} />, {
        onCloseRequest() { },
    });
}

function AvatarGalleryModal({ modalProps }: { modalProps: RenderModalProps; }) {
    const { onClose } = modalProps;

    useEffect(() => {
        activeGalleryCloser = onClose;
        const onKeyDown = (e: KeyboardEvent): void => {
            if (e.key === "Escape") onClose();
        };
        window.addEventListener("keydown", onKeyDown);
        return () => {
            if (activeGalleryCloser === onClose) activeGalleryCloser = null;
            window.removeEventListener("keydown", onKeyDown);
        };
    }, [onClose]);

    return (
        <div
            className={cl("gallery-backdrop")}
            onMouseDown={e => {
                if (e.target === e.currentTarget) onClose();
            }}
        >
            <div className={cl("gallery-window")}>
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
