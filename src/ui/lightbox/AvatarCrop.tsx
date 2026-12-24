/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { classNameFactory } from "@utils/css";
import { useEffect, useRef, useState } from "@webpack/common";

import { AvatarRecord } from "../../store";
import { STAGE_SIZES, useAvatarImage } from "../useAvatarImage";

const cl = classNameFactory("vc-avh-");
const MIN_CROP = 0.15;

function clamp(v: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, v));
}

interface CropRect {
    x: number;
    y: number;
    size: number;
}

export function AvatarCropOverlay({ userId, rec, onClose }: {
    userId: string;
    rec: AvatarRecord;
    onClose(): void;
}) {
    const { src, onLoad, onError } = useAvatarImage(userId, rec, STAGE_SIZES);
    const [crop, setCrop] = useState<CropRect>({ x: 0.08, y: 0.08, size: 0.84 });
    const [unavailable, setUnavailable] = useState(false);
    const frameRef = useRef<HTMLDivElement | null>(null);
    const stageRef = useRef<HTMLDivElement | null>(null);
    const dragRef = useRef<{ mode: "move" | "resize"; startX: number; startY: number; crop: CropRect; } | null>(null);

    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key !== "Escape") return;
            e.preventDefault();
            e.stopImmediatePropagation();
            onClose();
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [onClose]);

    const startDrag = (e: React.PointerEvent, mode: "move" | "resize") => {
        e.preventDefault();
        e.stopPropagation();
        (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
        dragRef.current = { mode, startX: e.clientX, startY: e.clientY, crop };
    };

    const onPointerMove = (e: React.PointerEvent) => {
        const drag = dragRef.current;
        const frame = frameRef.current;
        if (!drag || !frame) return;
        if (e.buttons === 0) {
            dragRef.current = null;
            return;
        }
        const rect = frame.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const dx = (e.clientX - drag.startX) / rect.width;
        const dy = (e.clientY - drag.startY) / rect.height;
        if (drag.mode === "move") {
            setCrop({
                ...drag.crop,
                x: clamp(drag.crop.x + dx, 0, 1 - drag.crop.size),
                y: clamp(drag.crop.y + dy, 0, 1 - drag.crop.size)
            });
        } else {
            const maxSize = Math.min(1 - drag.crop.x, 1 - drag.crop.y);
            setCrop({
                ...drag.crop,
                size: clamp(drag.crop.size + (dx + dy) / 2, Math.min(MIN_CROP, maxSize), maxSize)
            });
        }
    };

    const stopDrag = () => {
        dragRef.current = null;
    };

    return (
        <div
            className={cl("crop-backdrop")}
            onMouseDown={e => e.stopPropagation()}
            onClick={e => e.stopPropagation()}
        >
            <div className={cl("crop-head")}>
                <div>
                    <div className={cl("crop-title")}>Set avatar</div>
                    <div className={cl("crop-subtitle")}>Drag the square to move it, or the corner to resize.</div>
                </div>
                <button type="button" className={cl("crop-btn")} onClick={onClose}>Cancel</button>
            </div>

            <div
                ref={stageRef}
                className={cl("crop-stage")}
                onPointerMove={onPointerMove}
                onPointerUp={stopDrag}
                onPointerCancel={stopDrag}
            >
                <div ref={frameRef} className={cl("crop-frame")}>
                    <img
                        className={cl("crop-image")}
                        src={src}
                        alt=""
                        draggable={false}
                        onLoad={onLoad}
                        onError={onError}
                    />
                    <div
                        className={cl("crop-square")}
                        style={{
                            left: `${crop.x * 100}%`,
                            top: `${crop.y * 100}%`,
                            width: `${crop.size * 100}%`,
                            height: `${crop.size * 100}%`
                        }}
                        onPointerDown={e => startDrag(e, "move")}
                    >
                        <div className={cl("crop-grids")} aria-hidden="true" />
                        <div
                            className={cl("crop-handle")}
                            aria-label="Resize crop square"
                            role="slider"
                            onPointerDown={e => startDrag(e, "resize")}
                        />
                    </div>
                </div>
            </div>

            {unavailable ? (
                <div className={cl("crop-unavailable")} role="status">
                    <span className={cl("crop-unavailable-icon")} aria-hidden="true">
                        <svg viewBox="0 0 24 24" width={22} height={22} fill="currentColor">
                            <path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z" />
                        </svg>
                    </span>
                    <span className={cl("crop-unavailable-text")}>
                        <strong>Setting avatar is temporarily unavailable</strong>
                        <span>Choosing the crop area works, but applying it will be enabled in a future update.</span>
                    </span>
                    <button type="button" className={cl("crop-btn")} onClick={onClose}>Close</button>
                </div>
            ) : (
                <div className={cl("crop-actions")}>
                    <button type="button" className={cl("crop-btn")} onClick={onClose}>Cancel</button>
                    <button type="button" className={cl("crop-btn", "primary")} onClick={() => setUnavailable(true)}>
                        Set avatar
                    </button>
                </div>
            )}
        </div>
    );
}
