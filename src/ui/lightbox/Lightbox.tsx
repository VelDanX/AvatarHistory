/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { classNameFactory } from "@utils/css";
import { copyWithToast } from "@utils/discord";
import { chooseFile } from "@utils/web";
import {
    ContextMenuApi,
    Menu,
    moment,
    RelationshipStore,
    showToast,
    useCallback,
    useEffect,
    useLayoutEffect,
    useRef,
    UserStore,
    useState
} from "@webpack/common";

import { settings } from "../../settings";
import {
    AvatarRecord,
    buildAvatarUrl,
    clearUserHistory,
    removeRecord,
    setTracked,
    useTrackedUsers
} from "../../store";
import { markOwnRequest } from "../../sync/ownRequests";
import { forgetAvatarEvidence } from "../../tracking";
import { readClipboardImage } from "../imageClipboard";
import { mountOverlay, OverlayHandle, pushEscapeHandler } from "../overlay";
import { recordCdnSize, STAGE_SIZES, useAvatarImage } from "../useAvatarImage";
import { applyAvatar, applyPickedAvatar, copyAvatarImage, downloadAvatar, rememberCurrentAvatar } from "./actions";
import { AvatarCropSquare, CropRect } from "./AvatarCrop";
import { AvatarRail } from "./AvatarRail";
import { ConfirmBar } from "./ConfirmBar";
import { openGearMenu } from "./gearMenu";
import { openImageContextMenu } from "./imageMenu";
import { LightboxToolbar } from "./LightboxToolbar";
import { LightboxItem, LightboxSource, useLightboxState } from "./useLightboxState";

const cl = classNameFactory("vc-avh-");
const SWIPE_THRESHOLD = 48;

function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "";
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 100 * 1024 ? 0 : 1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(bytes >= 100 * 1024 * 1024 ? 0 : 1)} MB`;
}

function ArrowWithTail({ dir }: { dir: "left" | "right" }) {
    return (
        <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden>
            <path
                d={dir === "left" ? "M7 2.5 2.5 8 7 13.5" : "M9 2.5 13.5 8 9 13.5"}
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
            />
            <path d="M2.5 8h11" stroke="currentColor" strokeWidth={2} strokeLinecap="round" />
        </svg>
    );
}

const activeLightboxes = new Set<OverlayHandle>();

/** Closes every open avatar lightbox (called on plugin stop, before blob URLs are revoked). */
export function closeAvatarLightbox(): void {
    for (const handle of [...activeLightboxes]) {
        activeLightboxes.delete(handle);
        handle.close();
    }
}

export function openAvatarLightbox(userId: string, initialIndex = 0, initialKey?: string): void {
    openLightboxOverlay({ kind: "user", userId }, initialIndex, initialKey);
}

export function openAvatarGalleryLightbox(initialKey?: string): void {
    openLightboxOverlay({ kind: "gallery" }, 0, initialKey);
}

function openLightboxOverlay(source: LightboxSource, initialIndex: number, initialKey?: string): void {
    closeAvatarLightbox();
    let handle: OverlayHandle | null = null;
    handle = mountOverlay(close => (
        <AvatarLightbox
            source={source}
            initialIndex={initialIndex}
            initialKey={initialKey}
            onClose={() => {
                if (handle) activeLightboxes.delete(handle);
                close();
            }}
        />
    ));
    activeLightboxes.add(handle);
}

/** Largest scale the stage image zooms to; 1 is the fit size. */
const ZOOM_MIN = 1;
const ZOOM_MAX = 5;
/** Scale a double-click jumps to from the fit size. */
const ZOOM_CLICK = 2;

function clamp(v: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, v));
}

/** How far the image may be panned at `scale` before its edge leaves the
 *  frame. The frame is the visible square the image is clipped to. */
function panLimits(el: HTMLImageElement, scale: number): { x: number; y: number; } {
    const frame = el.parentElement;
    if (!frame) return { x: 0, y: 0 };
    return {
        x: Math.max(0, (el.offsetWidth * scale - frame.clientWidth) / 2),
        y: Math.max(0, (el.offsetHeight * scale - frame.clientHeight) / 2),
    };
}

/** Nav arrow. A flex item of the stage that hugs the frame, so the distance
 *  between arrow and image is fixed at any window size — unlike a hardcoded
 *  offset from the screen centre, which either covers the image or drifts off
 *  into the void as the frame shrinks. */
function NavButton({ dir, onClick }: { dir: "left" | "right"; onClick(): void; }) {
    const prev = dir === "left";
    return (
        <button
            type="button"
            className={cl("lb-nav-btn", prev ? "prev" : "next")}
            aria-label={prev ? "Previous" : "Next"}
            data-tip={prev ? "Previous (←)" : "Next (→)"}
            data-nav={prev ? "prev" : "next"}
            onMouseDown={e => e.stopPropagation()}
            onClick={e => { e.stopPropagation(); onClick(); }}
        >
            <ArrowWithTail dir={dir} />
        </button>
    );
}

/** Main stage image. Mounted with a `key` on `rec.hash`: the stored-copy fetch
 *  and the CDN fallback chain both belong to a single record. The wheel zooms
 *  around the cursor and a double-click jumps toward the pointer (again to
 *  reset); dragging pans. The image is magnified inside its frame and never
 *  leaves it. Every new scale is handed to `onZoomChange`, starting from the
 *  fit scale each remount brings. */
function StageImage({ userId, rec, onContextMenu, onZoomChange, onSourceChange, crop, onCropChange, cropDisabled }: {
    userId: string;
    rec: AvatarRecord;
    onContextMenu(e: React.MouseEvent): void;
    /** Called with the current scale whenever it changes. */
    onZoomChange(scale: number): void;
    /** Reports the actual displayed source, including CDN fallback winners. */
    onSourceChange(hash: string, src: string): void;
    crop?: CropRect;
    onCropChange?(crop: CropRect): void;
    cropDisabled?: boolean;
}) {
    const cropActive = crop != null;
    const { src, onLoad, onError } = useAvatarImage(userId, rec, STAGE_SIZES);
    const imgRef = useRef<HTMLImageElement | null>(null);
    const viewRef = useRef({ s: ZOOM_MIN, x: 0, y: 0 });
    const [view, setView] = useState(viewRef.current);
    const [panning, setPanning] = useState(false);
    const drag = useRef<{ x: number; y: number; panX: number; panY: number; } | null>(null);
    /** Last moment a pan actually moved the image, so the drag's pointerup
     *  cannot double as the first click of a double-click zoom reset. */
    const lastPanAtRef = useRef(0);

    useEffect(() => {
        onSourceChange(rec.hash, src);
    }, [onSourceChange, rec.hash, src]);

    const applyView = useCallback((next: { s: number; x: number; y: number; }): void => {
        viewRef.current = next;
        setView(next);
        onZoomChange(next.s);
    }, [onZoomChange]);

    // Zoom keeping the point under (px, py) fixed. The frame is never
    // transformed, so its centre is the image's untransformed centre even while
    // a transform transition is still running.
    const zoomAt = useCallback((target: number, px: number, py: number): void => {
        const el = imgRef.current;
        const frame = el?.parentElement;
        if (!el || !frame) return;
        const scale = clamp(target, ZOOM_MIN, ZOOM_MAX);
        const cur = viewRef.current;
        if (scale <= ZOOM_MIN) {
            applyView({ s: ZOOM_MIN, x: 0, y: 0 });
            return;
        }
        const rect = frame.getBoundingClientRect();
        const cx = (rect.left + rect.right) / 2;
        const cy = (rect.top + rect.bottom) / 2;
        const k = scale / cur.s;
        const lim = panLimits(el, scale);
        // Anchor the pointer: T' = k*T + (pointer - centre)*(1 - k).
        applyView({
            s: scale,
            x: clamp(cur.x * k + (px - cx) * (1 - k), -lim.x, lim.x),
            y: clamp(cur.y * k + (py - cy) * (1 - k), -lim.y, lim.y),
        });
    }, [applyView]);

    // Remounted per record (key={rec.hash}), so the view above starts at the
    // fit scale again: report it once so an outside observer can't keep the
    // previous record's zoom.
    useEffect(() => {
        onZoomChange(ZOOM_MIN);
    }, [onZoomChange]);

    // Cropping always works on the undimmed, unzoomed image.
    useEffect(() => {
        if (!cropActive) return;
        drag.current = null;
        setPanning(false);
        applyView({ s: ZOOM_MIN, x: 0, y: 0 });
    }, [cropActive, applyView]);

    // Native non-passive listener so zooming the wheel doesn't scroll the app.
    useEffect(() => {
        const el = imgRef.current;
        if (!el) return;
        const onWheel = (e: WheelEvent): void => {
            e.preventDefault();
            if (cropActive) return;
            const step = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1;
            zoomAt(viewRef.current.s * Math.exp(-e.deltaY * step * 0.0015), e.clientX, e.clientY);
        };
        el.addEventListener("wheel", onWheel, { passive: false });
        return () => el.removeEventListener("wheel", onWheel);
    }, [zoomAt, cropActive]);

    const zoomed = view.s > ZOOM_MIN + 0.01;

    const onDoubleClick = (e: React.MouseEvent<HTMLImageElement>): void => {
        if (cropActive) return;
        if (Date.now() - lastPanAtRef.current < 350) return;
        if (zoomed) applyView({ s: ZOOM_MIN, x: 0, y: 0 });
        else zoomAt(ZOOM_CLICK, e.clientX, e.clientY);
    };

    const onPointerDown = (e: React.PointerEvent<HTMLImageElement>): void => {
        if (cropActive || !zoomed) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, y: e.clientY, panX: viewRef.current.x, panY: viewRef.current.y };
        setPanning(true);
    };

    const onPointerMove = (e: React.PointerEvent<HTMLImageElement>): void => {
        const d = drag.current;
        if (!d) return;
        if (Math.abs(e.clientX - d.x) > 3 || Math.abs(e.clientY - d.y) > 3) lastPanAtRef.current = Date.now();
        const lim = panLimits(e.currentTarget, viewRef.current.s);
        applyView({
            s: viewRef.current.s,
            x: clamp(d.panX + e.clientX - d.x, -lim.x, lim.x),
            y: clamp(d.panY + e.clientY - d.y, -lim.y, lim.y),
        });
    };

    const onPointerUp = (e: React.PointerEvent<HTMLImageElement>): void => {
        drag.current = null;
        setPanning(false);
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
        }
    };

    return (
        <div className={cl("lb-frame")}>
            <img
                ref={imgRef}
                className={cl("lb-img", zoomed && "zoomed", panning && "panning")}
                src={src}
                alt={`Avatar from ${new Date(rec.timestamp).toLocaleString()}`}
                draggable={false}
                style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})` }}
                onDoubleClick={onDoubleClick}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
                onLostPointerCapture={onPointerUp}
                onLoad={onLoad}
                onError={onError}
                onContextMenu={onContextMenu}
            />
            {crop && (
                <AvatarCropSquare
                    crop={crop}
                    onChange={next => onCropChange?.(next)}
                    disabled={cropDisabled}
                />
            )}
        </div>
    );
}

/** Small owner avatar in the info pill. Marked as a plugin request so the
 *  resource sweep does not count this UI preview as a live avatar sighting. */
function OwnerAvatar({ src, className }: { src: string; className: string; }) {
    useLayoutEffect(() => {
        if (src.startsWith("https://cdn.discordapp.com/")) markOwnRequest(src);
    }, [src]);
    return <img className={className} src={src} alt="" draggable={false} />;
}

function AvatarLightbox({ source, initialIndex, initialKey, onClose }: {
    source: LightboxSource;
    initialIndex: number;
    initialKey?: string | null;
    onClose(): void;
}) {
    const escapeRef = useRef(onClose);
    escapeRef.current = onClose;
    const cropEscapeRef = useRef<(() => boolean) | null>(null);
    const confirmEscapeRef = useRef<(() => boolean) | null>(null);
    useEffect(() => pushEscapeHandler(() => {
        if (confirmEscapeRef.current?.()) return true;
        if (cropEscapeRef.current?.()) return true;
        // Let an open context menu consume Escape without closing the viewer.
        if (document.querySelector(".vc-avh-lb-menu")) {
            // Close the menu here instead of returning false: the press belongs
            // to this overlay, and letting it reach Discord would close the
            // settings modal underneath as well.
            ContextMenuApi.closeContextMenu();
            return true;
        }
        escapeRef.current();
        return true;
    }), []);
    const {
        items,
        rec,
        userId,
        recCount,
        index,
        setIndex,
        go,
        railRef,
        keySinkRef,
        touchX,
        registerActiveRef,
    } = useLightboxState(source, initialIndex, initialKey ?? null, onClose);
    const isSelf = userId === UserStore.getCurrentUser()?.id;
    const tracked = useTrackedUsers();
    const autoTrackedFriend = !isSelf && settings.store.trackFriends && RelationshipStore.isFriend(userId);
    const isTrackedUser = isSelf ? settings.store.trackSelf : autoTrackedFriend || tracked.has(userId);
    const toggleTrack = () => {
        const next = !tracked.has(userId);
        void setTracked(userId, next).then(() => {
            if (next) return rememberCurrentAvatar(userId);
        }).catch(() => {
            showToast({ text: "Failed to update tracking", variant: "critical" });
        });
    };

    const [deleteTarget, setDeleteTarget] = useState<LightboxItem | null>(null);
    const [confirmClear, setConfirmClear] = useState(false);
    // Only one confirm bar can own the slot at a time.
    const openDeleteConfirm = (target: LightboxItem): void => {
        setConfirmClear(false);
        setDeleteTarget(target);
    };
    const openClearConfirm = (): void => {
        setDeleteTarget(null);
        setConfirmClear(true);
    };
    const [cropTarget, setCropTarget] = useState<LightboxItem | null>(null);
    const [localCrop, setLocalCrop] = useState<{ file: File; url: string; dims?: { width: number; height: number; }; } | null>(null);
    const [crop, setCrop] = useState<CropRect>({ x: 0, y: 0, size: 1 });
    const [cropBusy, setCropBusy] = useState(false);
    /** Current stage zoom, mirrored up from StageImage; 1 is the fit size. */
    const [scale, setScale] = useState(ZOOM_MIN);
    const [stageSource, setStageSource] = useState<{ hash: string; url: string; } | null>(null);

    const onStageSourceChange = useCallback((hash: string, url: string) => {
        setStageSource({ hash, url });
    }, []);

    // The stage image's zoom, kept in the parent so the info pill can show it.
    // StageImage remounts (and resets to the fit scale) per record, so this
    // follows whenever the record changes.
    const onZoomChange = useCallback((s: number) => setScale(s), []);

    // A record-scoped confirmation must not follow navigation to another hash.
    // The captured target below also covers a confirm click in the same frame.
    useEffect(() => {
        navEpochRef.current++;
        setDeleteTarget(null);
        setConfirmClear(false);
        setCropTarget(null);
        setLocalCrop(prev => {
            if (prev) URL.revokeObjectURL(prev.url);
            return null;
        });
        setCropBusy(false);
        setCrop({ x: 0, y: 0, size: 1 });
    }, [userId, rec?.hash]);

    // Release a picked file preview when the viewer closes.
    const localCropRef = useRef<{ file: File; url: string; dims?: { width: number; height: number; }; } | null>(null);
    localCropRef.current = localCrop;
    const mountedRef = useRef(true);
    const pickerBusyRef = useRef(false);
    /** Bumped on record navigation so an in-flight picker/decode cannot land on the new record. */
    const navEpochRef = useRef(0);
    useEffect(() => () => {
        mountedRef.current = false;
        if (localCropRef.current) URL.revokeObjectURL(localCropRef.current.url);
    }, []);

    // Single source of truth for confirm actions, invoked ONLY from the buttons'
    // onClick. (These used to fire twice: a capture-phase window click listener
    // on [data-confirm] plus the React onClick.)
    const confirmDeleteRecord = async (): Promise<void> => {
        const target = deleteTarget;
        setDeleteTarget(null);
        if (!target) return;
        try {
            if (await removeRecord(target.userId, target.rec)) {
                forgetAvatarEvidence(target.userId, target.rec.hash);
                showToast({ text: "Avatar deleted", variant: "success" });
            } else {
                showToast({ text: "Avatar was not deleted", variant: "default" });
            }
        } catch {
            showToast({ text: "Failed to delete avatar", variant: "critical" });
        }
    };

    const confirmClearHistory = async (): Promise<void> => {
        setConfirmClear(false);
        try {
            await clearUserHistory(userId);
            forgetAvatarEvidence(userId);
            showToast({ text: "History cleared", variant: "success" });
        } catch {
            showToast({ text: "Failed to clear history", variant: "critical" });
        }
    };

    const handleRememberCurrent = async (): Promise<void> => {
        try {
            if (await rememberCurrentAvatar(userId)) showToast({ text: "Avatar saved", variant: "success" });
            else showToast({ text: "No avatar to save", variant: "critical" });
        } catch {
            showToast({ text: "Failed to remember avatar", variant: "critical" });
        }
    };

    const clearLocalCrop = (): void => {
        setLocalCrop(prev => {
            if (prev) URL.revokeObjectURL(prev.url);
            return null;
        });
    };

    const cropping = cropTarget !== null || localCrop !== null;

    const openCrop = (target: LightboxItem): void => {
        if (cropBusy) return;
        clearLocalCrop();
        setCrop({ x: 0, y: 0, size: 1 });
        setCropBusy(false);
        setCropTarget(target);
    };

    const showLocalFile = async (file: File, expectedEpoch = navEpochRef.current): Promise<void> => {
        setCropTarget(null);
        const url = URL.createObjectURL(file);
        let dims: { width: number; height: number; } | undefined;
        try {
            const img = new Image();
            await new Promise<void>(resolve => {
                img.onload = () => resolve();
                img.onerror = () => resolve();
                img.src = url;
            });
            if (img.naturalWidth && img.naturalHeight) dims = { width: img.naturalWidth, height: img.naturalHeight };
        } catch { }
        if (!mountedRef.current || navEpochRef.current !== expectedEpoch) {
            // The viewer closed or moved to another record while the picker/decode was in flight.
            URL.revokeObjectURL(url);
            return;
        }
        setLocalCrop(prev => {
            if (prev) URL.revokeObjectURL(prev.url);
            return { file, url, dims };
        });
        setCrop({ x: 0, y: 0, size: 1 });
        setScale(ZOOM_MIN);
        setCropBusy(false);
    };

    const openLocalCrop = async (): Promise<void> => {
        if (cropBusy || pickerBusyRef.current) return;
        pickerBusyRef.current = true;
        const epoch = navEpochRef.current;
        try {
            const file = await chooseFile("image/png,image/jpeg,image/webp,image/gif");
            if (!file) return;
            await showLocalFile(file, epoch);
        } catch {
            showToast({ text: "Could not open the image picker", variant: "critical" });
        } finally {
            pickerBusyRef.current = false;
        }
    };

    const openClipboardCrop = async (): Promise<void> => {
        if (cropBusy || pickerBusyRef.current) return;
        pickerBusyRef.current = true;
        const epoch = navEpochRef.current;
        try {
            const file = await readClipboardImage();
            if (!file) {
                showToast({ text: "No image in clipboard", variant: "critical" });
                return;
            }
            await showLocalFile(file, epoch);
        } catch {
            showToast({ text: "Could not read the clipboard", variant: "critical" });
        } finally {
            pickerBusyRef.current = false;
        }
    };

    const cancelCrop = (): void => {
        if (cropBusy) return;
        clearLocalCrop();
        setCropTarget(null);
        setCropBusy(false);
    };

    cropEscapeRef.current = () => {
        if (!cropping) return false;
        if (!cropBusy) cancelCrop();
        return true;
    };

    confirmEscapeRef.current = () => {
        if (deleteTarget) {
            setDeleteTarget(null);
            return true;
        }
        if (confirmClear) {
            setConfirmClear(false);
            return true;
        }
        return false;
    };

    const confirmCrop = async (): Promise<void> => {
        if (cropBusy) return;
        const target = cropTarget;
        const local = localCrop;
        if (!target && !local) return;
        setCropBusy(true);
        try {
            const ok = local
                ? await applyPickedAvatar(local.file, crop)
                : await applyAvatar(target!.userId, target!.rec, crop);
            if (ok) {
                clearLocalCrop();
                setCropTarget(null);
                setCrop({ x: 0, y: 0, size: 1 });
            }
        } finally {
            setCropBusy(false);
        }
    };

    useEffect(() => {
        if (!cropping) return;
        const onKeyDown = (e: KeyboardEvent): void => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                // Let the crop square/handles handle their own arrow keys.
                const target = e.target as Element | null;
                if (target?.closest?.(`.${cl("crop-square")}`)) return;
                e.preventDefault();
                e.stopImmediatePropagation();
            }
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [cropping, cropBusy]);

    if (!rec) return null;

    // While a confirm bar is open it owns the rail's slot, so the thumbnails
    // fade out instead of sitting behind it (see .vc-avh-confirming).
    const confirming = deleteTarget != null || confirmClear;

    const date = moment(rec.timestamp);
    // Preferred CDN URL used until StageImage reports its actual source (and
    // whenever that source is a local blob or the dated placeholder).
    const cdnUrl = buildAvatarUrl(userId, rec.hash, rec.format, recordCdnSize(rec, STAGE_SIZES[0]), rec.avatarId);
    const off = date.utcOffset();
    const tz = `${off < 0 ? "-" : "+"}${Math.floor(Math.abs(off) / 60)}${Math.abs(off) % 60 ? `:${String(Math.abs(off) % 60).padStart(2, "0")}` : ""}`;
    const currentUser = UserStore.getCurrentUser();
    const owner = UserStore.getUser(userId) ?? (currentUser?.id === userId ? currentUser : undefined);
    const ownerName = owner?.globalName ?? owner?.username ?? "Unknown user";
    let ownerAvatar = "";
    try {
        ownerAvatar = owner?.avatar
            ? `https://cdn.discordapp.com/avatars/${userId}/${owner.avatar}.${owner.avatar.toLowerCase().startsWith("a_") ? "gif" : "png"}?size=64`
            : `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(userId) >> 22n) % 6n)}.png`;
    } catch {
        ownerAvatar = "https://cdn.discordapp.com/embed/avatars/0.png";
    }

    const handleDownload = (): void => void downloadAvatar(userId, rec);
    const actualCdnUrl = stageSource?.hash === rec.hash && stageSource.url.startsWith("https://cdn.discordapp.com/")
        ? stageSource.url
        : cdnUrl;
    const handleCopy = (): void => {
        void copyWithToast(actualCdnUrl, "Avatar URL copied").catch(() => {
            showToast({ text: "Failed to copy avatar URL", variant: "critical" });
        });
    };
    const handleCopyImage = (): void => void copyAvatarImage(userId, rec, actualCdnUrl);

    const imageMenuDeps = {
        onSet: () => openCrop({ userId, rec }),
        onPick: () => void openLocalCrop(),
        onPaste: () => void openClipboardCrop(),
        onDownload: handleDownload,
        onCopyImage: handleCopyImage,
        onCopy: handleCopy,
        onDelete: () => openDeleteConfirm({ userId, rec }),
    };

    const openSetMenu = (e: React.MouseEvent<HTMLButtonElement>): void => {
        e.preventDefault();
        e.stopPropagation();
        ContextMenuApi.openContextMenu(e, () => (
            <Menu.Menu
                navId="vc-avh-lb-set-menu"
                className={cl("lb-menu")}
                onClose={ContextMenuApi.closeContextMenu}
                aria-label="Set avatar"
            >
                <Menu.MenuItem
                    id="set-saved-avatar"
                    label="Set as avatar"
                    action={() => openCrop({ userId, rec })}
                />
                <Menu.MenuItem
                    id="set-local-image"
                    label="Choose image from computer…"
                    action={() => void openLocalCrop()}
                />
                <Menu.MenuItem
                    id="set-clipboard-image"
                    label="Paste image from clipboard"
                    action={() => void openClipboardCrop()}
                />
            </Menu.Menu>
        ));
    };

    const gearMenuDeps = {
        rememberCurrent: () => void handleRememberCurrent(),
        isTrackedUser,
        toggleTrack,
        trackingDisabled: isSelf || autoTrackedFriend,
        automaticTrackingLabel: isSelf
            ? settings.store.trackSelf ? "Tracked automatically (you)" : "Self tracking disabled in settings"
            : autoTrackedFriend ? "Tracked automatically (friend)" : undefined,
        onClear: () => openClearConfirm(),
    };

    return (
        <div
            className={cl("lightbox-backdrop", confirming && "confirming")}
            onMouseDown={() => keySinkRef.current?.focus()}
            onClick={e => {
                if (cropping || confirming) return;
                if (e.target === e.currentTarget) {
                    onClose();
                    return;
                }
                const el = e.target as HTMLElement;
                const nav = el.closest?.("[data-nav]") as HTMLElement | null;
                if (nav) go(nav.dataset.nav === "prev" ? -1 : 1);
            }}
            onTouchStart={e => {
                if (cropping || confirming) {
                    touchX.current = null;
                    return;
                }
                const target = e.target as HTMLElement;
                if (target.closest?.(
                    `.${cl("lb-rail")}, .${cl("lb-toolbar")}, .${cl("lb-confirm")}, `
                    + `.${cl("lb-menu")}, [data-nav], .${cl("lb-img")}.${cl("zoomed")}`
                )) {
                    touchX.current = null;
                    return;
                }
                touchX.current = e.touches[0]?.clientX ?? null;
            }}
            onTouchEnd={e => {
                const start = touchX.current;
                touchX.current = null;
                if (start == null || confirming) return;
                const dx = (e.changedTouches[0]?.clientX ?? start) - start;
                if (Math.abs(dx) > SWIPE_THRESHOLD) go(dx < 0 ? 1 : -1);
            }}
        >
            <div
                ref={keySinkRef}
                tabIndex={-1}
                style={{ position: "absolute", width: 0, height: 0, outline: "none", overflow: "hidden" }}
            />

            <div className={cl("lb-info")}>
                <span className={cl("lb-owner")}>
                    <OwnerAvatar className={cl("lb-owner-avatar")} src={ownerAvatar} />
                    <span className={cl("lb-owner-name")}>{ownerName}</span>
                </span>
                <span className={cl("lb-sep")} aria-hidden="true" />
                <span className={cl("lb-position")}>
                    <span className={cl("lb-counter")}>{index + 1} of {recCount}</span>
                    <span className={cl("lb-zoom")}>{Math.round(scale * 100)}%</span>
                </span>
                <span className={cl("lb-sep")} aria-hidden="true" />
                <span className={cl("lb-meta")}>
                    {(localCrop
                        ? [
                            `Local image — ${localCrop.file.name}`,
                            localCrop.dims ? `${localCrop.dims.width}×${localCrop.dims.height}` : "",
                            (localCrop.file.name.split(".").pop() ?? "").toUpperCase(),
                            formatBytes(localCrop.file.size),
                        ]
                        : [
                            `${date.format("D MMM YYYY H:mm")} UTC${tz}`,
                            rec.width && rec.height ? `${rec.width}×${rec.height}` : "",
                            rec.format ? rec.format.toUpperCase() : "",
                            formatBytes(rec.size),
                        ]).filter(Boolean).join(" · ")}
                </span>
            </div>

            <div className={cl("lb-stage", recCount > 1 && "has-nav")}>
                {recCount > 1 && !cropping && !confirming && <NavButton dir="left" onClick={() => go(-1)} />}

                {localCrop ? (
                    <div className={cl("lb-frame")}>
                        <img
                            className={cl("lb-img")}
                            src={localCrop.url}
                            alt={localCrop.file.name}
                            draggable={false}
                        />
                        <AvatarCropSquare
                            crop={crop}
                            onChange={setCrop}
                            disabled={cropBusy}
                        />
                    </div>
                ) : (
                    <StageImage
                        key={`${userId}:${rec.hash}`}
                        userId={userId}
                        rec={rec}
                        onContextMenu={e => {
                            if (!cropping) openImageContextMenu(e, imageMenuDeps);
                        }}
                        onZoomChange={onZoomChange}
                        onSourceChange={onStageSourceChange}
                        crop={cropTarget ? crop : undefined}
                        onCropChange={setCrop}
                        cropDisabled={cropBusy}
                    />
                )}

                {recCount > 1 && !cropping && !confirming && <NavButton dir="right" onClick={() => go(1)} />}
            </div>

            {cropping ? (
                <div className={cl("lb-toolbar", "lb-toolbar-crop")}>
                    <span className={cl("lb-crop-hint")}>Drag the square to move it, or a corner to resize.</span>
                    <button type="button" className={cl("crop-btn")} onClick={cancelCrop} disabled={cropBusy}>
                        Cancel
                    </button>
                    <button
                        type="button"
                        className={cl("crop-btn", "primary")}
                        onClick={() => void confirmCrop()}
                        disabled={cropBusy}
                    >
                        {cropBusy ? "Setting…" : "Set as avatar"}
                    </button>
                </div>
            ) : (
                <LightboxToolbar
                    rec={rec}
                    onSet={openSetMenu}
                    onDownload={handleDownload}
                    onCopy={handleCopy}
                    onDelete={() => openDeleteConfirm({ userId, rec })}
                    onMoreClick={e => openGearMenu(e, gearMenuDeps)}
                    onMoreContextMenu={e => openGearMenu(e, gearMenuDeps)}
                />
            )}

            {deleteTarget && (
                <ConfirmBar
                    text="Delete this avatar?"
                    okLabel="Delete"
                    onOk={() => void confirmDeleteRecord()}
                    onCancel={() => setDeleteTarget(null)}
                />
            )}

            {confirmClear && (
                <ConfirmBar
                    text="Clear all history for this user?"
                    okLabel="Clear"
                    onOk={() => void confirmClearHistory()}
                    onCancel={() => setConfirmClear(false)}
                />
            )}

            {cropBusy && (
                <div className={cl("lb-progress")}>
                    <div className={cl("lb-progress-label")}>
                        <span className={cl("lb-progress-spinner")} />
                        Setting avatar…
                    </div>
                    <div className={cl("lb-progress-bar")}>
                        <div className={cl("lb-progress-bar-fill")} />
                    </div>
                </div>
            )}

            <AvatarRail
                items={items}
                index={index}
                onSelect={setIndex}
                railRef={railRef}
                registerActiveRef={registerActiveRef}
                interactive={!confirming && !cropping}
            />
        </div>
    );
}
