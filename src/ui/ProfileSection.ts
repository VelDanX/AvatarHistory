/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { AvatarRecord } from "../store";
import { getHistory } from "../store";
import { recordCdnSize } from "../cdnUrl";
import { captureUserFromStore, shouldTrack } from "../tracking";
import { PREVIEW_COUNT, PREVIEW_THUMB_SIZE, THUMB_REQUEST_SIZE, imageSrcFor } from "./common";
import { isImageUnavailable } from "../store";
import { placeholderTile } from "./avatarPlaceholder";
import { openAvatarHistoryModal } from "./lightbox/Lightbox";

export function renderProfileSection({ userId }: Equicord.ProfileSectionProps): Equicord.UiNode | null {
    if (typeof userId !== "string" || !userId) return null;
    if (shouldTrack(userId)) captureUserFromStore(userId);
    const recs = getHistory(userId);
    if (!recs.length) return null;
    const count = recs.length;
    const thumbs: Equicord.UiNode[] = recs.slice(0, PREVIEW_COUNT).map((rec, index) => ({
        type: "stack",
        width: PREVIEW_THUMB_SIZE,
        height: PREVIEW_THUMB_SIZE,
        flexShrink: 0,
        radius: 12,
        overflowHidden: true,
        background: "#00000000",
        action: `open:${userId}:${index}:${rec.hash.toLowerCase()}`,
        hover: true,
        hoverBackground: "#ffffff14",
        children: [
            isImageUnavailable(userId, rec)
                ? placeholderTile(rec, PREVIEW_THUMB_SIZE, 10)
                : {
                    type: "image",
                    src: imageSrcFor(userId, rec, recordCdnSize(rec, THUMB_REQUEST_SIZE)),
                    width: PREVIEW_THUMB_SIZE,
                    height: PREVIEW_THUMB_SIZE,
                    flexShrink: 0,
                    size: PREVIEW_THUMB_SIZE,
                    radius: 12
                }
        ]
    }));
    return {
        type: "stack",
        width: "100%",
        gap: 8,
        children: [
            {
                type: "row",
                width: "100%",
                gap: 8,
                align: "center",
                padding: 4,
                radius: 8,
                action: `open:${userId}:0:${recs[0].hash.toLowerCase()}`,
                hover: true,
                hoverBackground: "#ffffff0d",
                children: [
                    { type: "text", text: "AVATAR HISTORY", size: 14, weight: 700, color: "muted", hoverColor: "#a5b4ff" },
                    { type: "text", text: `${count} ${count === 1 ? "change" : "changes"}`, size: 12, color: "muted", hoverColor: "#a5b4ff" },
                    { type: "icon", icon: "icons/ArrowSmallRight.svg", size: 14, color: "muted", hoverColor: "#a5b4ff" }
                ]
            },
            { type: "row", width: "100%", gap: 6, children: thumbs }
        ]
    };
}

export function handleExtensionClick(payload: Equicord.UiClickEvent | undefined): void {
    if (!payload || payload.slot !== "profile_section" || payload.owner !== "AvatarHistory" || payload.id !== "avatarHistory") return;
    const action = String(payload.action ?? "");
    if (action.startsWith("open:")) {
        const rest = action.slice(5);
        let userId = rest || payload.userId || "";
        let start = 0;
        let startKey: string | undefined;
        const parts = rest.split(":");
        if (parts.length >= 2 && /^\d+$/.test(parts[0])) {
            const index = Number(parts[1]);
            if (Number.isInteger(index) && index >= 0) {
                userId = parts[0];
                start = index;
                if (parts[2]) startKey = `${parts[0]}:${parts[2].toLowerCase()}`;
            }
        }
        if (userId) openAvatarHistoryModal(userId, start, startKey);
        return;
    }
    if (action === "open" && payload.userId) openAvatarHistoryModal(payload.userId);
}
