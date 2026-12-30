/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { classNameFactory } from "@utils/css";
import { useEffect, useRef } from "@webpack/common";

const cl = classNameFactory("vc-avh-");
const MIN_CROP = 0.15;
/** Keyboard resize/move step, as a fraction of the frame. */
const CROP_KEY_STEP = 0.02;

type Corner = "nw" | "ne" | "sw" | "se";

function clamp(v: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, v));
}

function resizedCrop(crop: CropRect, corner: Corner, delta: number): CropRect {
    const min = Math.min(MIN_CROP, 0.95);
    if (corner === "se") {
        const max = Math.min(1 - crop.x, 1 - crop.y);
        return { ...crop, size: clamp(crop.size + delta, Math.min(min, max), max) };
    }
    if (corner === "nw") {
        const right = crop.x + crop.size;
        const bottom = crop.y + crop.size;
        const max = Math.min(right, bottom);
        const size = clamp(crop.size + delta, Math.min(min, max), max);
        return { x: right - size, y: bottom - size, size };
    }
    if (corner === "ne") {
        const bottom = crop.y + crop.size;
        const max = Math.min(1 - crop.x, bottom);
        const size = clamp(crop.size + delta, Math.min(min, max), max);
        return { ...crop, y: bottom - size, size };
    }
    const right = crop.x + crop.size;
    const max = Math.min(right, 1 - crop.y);
    const size = clamp(crop.size + delta, Math.min(min, max), max);
    return { ...crop, x: right - size, size };
}

/** Arrow keys that grow/shrink the square from each corner. */
const GROW_KEYS: Record<Corner, readonly string[]> = {
    nw: ["ArrowLeft", "ArrowUp"],
    ne: ["ArrowRight", "ArrowUp"],
    sw: ["ArrowLeft", "ArrowDown"],
    se: ["ArrowRight", "ArrowDown"],
};
const SHRINK_KEYS: Record<Corner, readonly string[]> = {
    nw: ["ArrowRight", "ArrowDown"],
    ne: ["ArrowLeft", "ArrowDown"],
    sw: ["ArrowRight", "ArrowUp"],
    se: ["ArrowLeft", "ArrowUp"],
};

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

    const startDrag = (e: React.PointerEvent, mode: "move" | Corner): void => {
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

    const onSquareKeyDown = (e: React.KeyboardEvent): void => {
        if (disabled) return;
        let dx = 0;
        let dy = 0;
        if (e.key === "ArrowLeft") dx = -1;
        else if (e.key === "ArrowRight") dx = 1;
        else if (e.key === "ArrowUp") dy = -1;
        else if (e.key === "ArrowDown") dy = 1;
        else return;
        e.preventDefault();
        e.stopPropagation();
        onChange({
            ...crop,
            x: clamp(crop.x + dx * CROP_KEY_STEP, 0, 1 - crop.size),
            y: clamp(crop.y + dy * CROP_KEY_STEP, 0, 1 - crop.size)
        });
    };

    const onHandleKeyDown = (e: React.KeyboardEvent, corner: Corner): void => {
        if (disabled) return;
        let delta = 0;
        if (GROW_KEYS[corner].includes(e.key)) delta = 1;
        else if (SHRINK_KEYS[corner].includes(e.key)) delta = -1;
        else return;
        e.preventDefault();
        e.stopPropagation();
        onChange(resizedCrop(crop, corner, delta * CROP_KEY_STEP));
    };

    return (
        <div
            className={cl("crop-square", "lb-crop-square")}
            role="button"
            tabIndex={disabled ? -1 : 0}
            aria-label="Move crop square"
            style={{
                left: `${crop.x * 100}%`,
                top: `${crop.y * 100}%`,
                width: `${crop.size * 100}%`,
                height: `${crop.size * 100}%`,
                pointerEvents: disabled ? "none" : undefined
            }}
            onPointerDown={e => startDrag(e, "move")}
            onKeyDown={onSquareKeyDown}
        >
            <div className={cl("crop-grids")} aria-hidden="true" />
            {(["nw", "ne", "sw", "se"] as const).map(corner => (
                <div
                    key={corner}
                    className={cl("crop-handle", `corner-${corner}`)}
                    role="slider"
                    tabIndex={disabled ? -1 : 0}
                    aria-label={`Resize crop square (${corner})`}
                    aria-valuemin={Math.round(MIN_CROP * 100)}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(crop.size * 100)}
                    onPointerDown={e => startDrag(e, corner)}
                    onKeyDown={e => onHandleKeyDown(e, corner)}
                />
            ))}
        </div>
    );
}
