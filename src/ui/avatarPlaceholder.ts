/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) port
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { AvatarRecord } from "../store";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function placeholderTexts(rec: AvatarRecord, scale: number): Equicord.UiNode[] {
    const date = new Date(rec.timestamp);
    const when = `${date.getDate()} ${MONTHS[date.getMonth()]}`;
    const year = String(date.getFullYear());
    const big = scale >= 200;
    const tiny = scale < 90;
    return [
        {
            type: "text",
            text: tiny ? when : "Invalid image",
            size: tiny ? 9 : big ? 30 : Math.max(7, Math.round(scale * 0.13)),
            weight: 600,
            color: "#d7e3db"
        },
        ...(tiny ? [] : [{
            type: "text",
            text: when,
            size: big ? 46 : Math.max(9, Math.round(scale * 0.17)),
            weight: 600,
            color: "#eef4f0"
        } as Equicord.UiNode]),
        ...(big ? [{
            type: "text",
            text: year,
            size: 28,
            color: "#b9c9c0"
        } as Equicord.UiNode] : [])
    ];
}

export function placeholderTile(rec: AvatarRecord, size: number, radius: number): Equicord.UiNode {
    return {
        type: "stack",
        width: size,
        height: size,
        radius,
        background: "#456b58",
        align: "center",
        justify: "center",
        gap: 0,
        overflowHidden: true,
        children: placeholderTexts(rec, size)
    };
}

export function placeholderStage(rec: AvatarRecord, stage: { max: number; }): Equicord.UiNode {
    return {
        type: "stack",
        fitSquare: stage,
        background: "#456b58",
        align: "center",
        justify: "center",
        gap: 4,
        action: "stage",
        rightAction: "image-menu",
        children: placeholderTexts(rec, 512)
    };
}
