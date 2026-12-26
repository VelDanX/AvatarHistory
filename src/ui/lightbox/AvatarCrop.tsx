/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { classNameFactory } from "@utils/css";
import { useEffect, useRef } from "@webpack/common";

const cl = classNameFactory("vc-avh-");
const MIN_CROP = 0.15;

function clamp(v: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, v));
}

export interface CropRect {
    x: number;
    y: number;
    size: number;
}

/** Movable/resizable crop square rendered over the lightbox stage frame. */
export function AvatarCropSquare({ crop, onChange, disabled = false }: {
    crop: CropRect;
    onChange(next: CropRect): void;
    disabled?: boolean;
}) {
    const cleanupRef = useRef<(() => void) | null>(null);

    useEffect(() => () => cleanupRef.current?.(), []);

    const startDrag = (e: React.PointerEvent, mode: "move" | "nw" | "ne" | "sw" | "se"): void => {
        if (disabled) return;
        e.preventDefault();
        e.stopPropagation();
        const frame = (e.currentTarget as HTMLElement).closest(`.${cl("lb-frame")}`) as HTMLElement | null;
        if (!frame) return;
        const rect = frame.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;

        cleanupRef.current?.();
        const startX = e.clientX;
        const startY = e.clientY;
        const startCrop = crop;
        const min = Math.min(MIN_CROP, 0.95);

        const onMove = (ev: PointerEvent): void => {
            if (ev.buttons === 0) {
                stop();
                return;
            }
            const dx = (ev.clientX - startX) / rect.width;
            const dy = (ev.clientY - startY) / rect.height;
            if (mode === "move") {
                onChange({
                    ...startCrop,
                    x: clamp(startCrop.x + dx, 0, 1 - startCrop.size),
                    y: clamp(startCrop.y + dy, 0, 1 - startCrop.size)
                });
                return;
            }
            // Corner drags keep the opposite corner fixed.
            if (mode === "se") {
                const max = Math.min(1 - startCrop.x, 1 - startCrop.y);
                onChange({
                    ...startCrop,
                    size: clamp(startCrop.size + (dx + dy) / 2, Math.min(min, max), max)
                });
            } else if (mode === "nw") {
                const right = startCrop.x + startCrop.size;
                const bottom = startCrop.y + startCrop.size;
                const max = Math.min(right, bottom);
                const size = clamp(startCrop.size - (dx + dy) / 2, Math.min(min, max), max);
                onChange({ x: right - size, y: bottom - size, size });
            } else if (mode === "ne") {
                const bottom = startCrop.y + startCrop.size;
                const max = Math.min(1 - startCrop.x, bottom);
                const size = clamp(startCrop.size + (dx - dy) / 2, Math.min(min, max), max);
                onChange({ ...startCrop, y: bottom - size, size });
            } else {
                const right = startCrop.x + startCrop.size;
                const max = Math.min(right, 1 - startCrop.y);
                const size = clamp(startCrop.size + (-dx + dy) / 2, Math.min(min, max), max);
                onChange({ ...startCrop, x: right - size, size });
            }
        };
        const stop = (): void => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", stop);
            window.removeEventListener("pointercancel", stop);
            if (cleanupRef.current === stop) cleanupRef.current = null;
        };
        cleanupRef.current = stop;
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", stop);
        window.addEventListener("pointercancel", stop);
    };

    return (
        <div
            className={cl("crop-square", "lb-crop-square")}
            style={{
                left: `${crop.x * 100}%`,
                top: `${crop.y * 100}%`,
                width: `${crop.size * 100}%`,
                height: `${crop.size * 100}%`,
                pointerEvents: disabled ? "none" : undefined
            }}
            onPointerDown={e => startDrag(e, "move")}
        >
            <div className={cl("crop-grids")} aria-hidden="true" />
            {(["nw", "ne", "sw", "se"] as const).map(corner => (
                <div
                    key={corner}
                    className={cl("crop-handle", `corner-${corner}`)}
                    aria-label={`Resize crop square (${corner})`}
                    role="slider"
                    onPointerDown={e => startDrag(e, corner)}
                />
            ))}
        </div>
    );
}
