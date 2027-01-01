/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { CloudDownloadIcon, CopyIcon, MainSettingsIcon, PencilSparkleIcon, TrashIcon } from "@components/Icons";
import { classNameFactory } from "@utils/css";

import { AvatarRecord } from "../../store";
import { IconButton } from "./IconButton";

const cl = classNameFactory("vc-avh-");

export function LightboxToolbar({
    rec,
    onSet,
    onDownload,
    onCopy,
    onDelete,
    onMoreClick,
    onMoreContextMenu
}: {
    rec: AvatarRecord;
    onSet(e: React.MouseEvent<HTMLButtonElement>): void;
    onDownload(): void;
    onCopy(): void;
    onDelete(): void;
    onMoreClick(e: React.MouseEvent<HTMLButtonElement>): void;
    onMoreContextMenu(e: React.MouseEvent<HTMLButtonElement>): void;
}) {
    return (
        <div className={cl("lb-toolbar")}>
            <IconButton
                tooltip="Set as avatar"
                className={cl("lb-btn", "lb-set")}
                onClick={e => onSet(e)}
            >
                <PencilSparkleIcon width={20} height={20} />
            </IconButton>
            <IconButton
                tooltip="Download"
                className={cl("lb-btn", "lb-download", rec.hasBlob && "has-blob")}
                onClick={onDownload}
            >
                <CloudDownloadIcon width={20} height={20} />
            </IconButton>
            <IconButton
                tooltip="Copy URL"
                className={cl("lb-btn", "lb-copy")}
                onClick={onCopy}
            >
                <CopyIcon width={20} height={20} />
            </IconButton>
            <IconButton
                tooltip="Delete"
                className={cl("lb-btn", "danger")}
                onClick={onDelete}
            >
                <TrashIcon width={20} height={20} />
            </IconButton>
            <IconButton
                tooltip="More"
                className={cl("lb-btn", "lb-more")}
                onClick={onMoreClick}
                onContextMenu={onMoreContextMenu}
            >
                <MainSettingsIcon width={20} height={20} />
            </IconButton>
        </div>
    );
}
