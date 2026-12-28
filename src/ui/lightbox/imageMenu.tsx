/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { classNameFactory } from "@utils/css";
import { ContextMenuApi, Menu } from "@webpack/common";

const cl = classNameFactory("vc-avh-");

export function openImageContextMenu(
    e: React.MouseEvent,
    deps: {
        onSet(): void;
        onPick(): void;
        onPaste(): void;
        onDownload(): void;
        onCopyImage(): void;
        onCopy(): void;
        onDelete(): void;
    }
): void {
    e.preventDefault();
    e.stopPropagation();
    const { onSet, onPick, onPaste, onDownload, onCopyImage, onCopy, onDelete } = deps;
    ContextMenuApi.openContextMenu(e, () => (
        <Menu.Menu
            navId="vc-avh-lb-img-menu"
            className={cl("lb-menu")}
            onClose={ContextMenuApi.closeContextMenu}
            aria-label="Avatar options"
        >
            <Menu.MenuItem id="set-avatar" label="Set as avatar" action={onSet} />
            <Menu.MenuItem id="choose-image" label="Choose image from computer…" action={onPick} />
            <Menu.MenuItem id="paste-image" label="Paste image from clipboard" action={onPaste} />
            <Menu.MenuItem
                id="download"
                label="Download"
                action={onDownload}
            />
            <Menu.MenuItem
                id="copy-image"
                label="Copy image"
                action={onCopyImage}
            />
            <Menu.MenuItem
                id="copy-url"
                label="Copy URL"
                action={onCopy}
            />
            <Menu.MenuItem
                id="delete"
                label="Delete"
                color="danger"
                action={onDelete}
            />
        </Menu.Menu>
    ));
}
