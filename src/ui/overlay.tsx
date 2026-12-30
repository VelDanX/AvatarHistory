/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { createRoot } from "@webpack/common";
import type { ReactElement } from "react";

/**
 * Full-window avatar overlays used to live inside Discord's modal tree, where
 * the modal backdrop swallowed clicks on the gallery tiles and its Close
 * button, and where Discord's own Escape handling closed the settings modal
 * underneath. Mounting our own root on document.body keeps pointer events and
 * keyboard ownership in one place.
 */
export interface OverlayHandle {
    close(): void;
}

export function mountOverlay(render: (close: () => void) => ReactElement): OverlayHandle {
    const host = document.createElement("div");
    host.className = "vc-avh-overlay-host";
    host.setAttribute("data-avh-internal", "");
    document.body.appendChild(host);
    const root = createRoot(host);
    let closed = false;
    const close = (): void => {
        if (closed) return;
        closed = true;
        // Defer so a React event handler running inside this tree is not
        // unmounted while it is still dispatching.
        queueMicrotask(() => {
            try {
                root.unmount();
            } finally {
                host.remove();
            }
        });
    };
    root.render(render(close));
    return { close };
}

/** Returns true when the key was consumed. */
type EscapeHandler = () => boolean;
const escapeStack: EscapeHandler[] = [];

/** Registers the top-most overlay Escape handler. Returns an unregister fn. */
export function pushEscapeHandler(handler: EscapeHandler): () => void {
    escapeStack.push(handler);
    return () => {
        const i = escapeStack.lastIndexOf(handler);
        if (i !== -1) escapeStack.splice(i, 1);
    };
}

let escapeHeld = false;

// Capture phase on window: runs before Discord's own listeners, so a held
// Escape cannot cascade through the modals stacked underneath an overlay.
function onEscapeCapture(e: KeyboardEvent): void {
    if (e.key !== "Escape" && e.code !== "Escape") return;
    // No overlay of ours is open and no overlay-owned press is held: leave the
    // client's Escape handling untouched. A held key from an overlay press
    // stays swallowed until keyup, or closing our overlay would cascade into
    // the modal underneath.
    if (!escapeStack.length && !escapeHeld) return;
    // A repeat means the key is still held from the press that was already
    // handled (possibly after our overlay unmounted). Swallow it whole.
    if (e.repeat || escapeHeld) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
    }
    // Any overlay owns the press: holding Escape must never cascade into the
    // modals or pages underneath, even when an inner menu (not us) handles the
    // first press and closes itself.
    escapeHeld = true;
    const handler = escapeStack[escapeStack.length - 1];
    if (!handler?.()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
}

function onEscapeUp(e: KeyboardEvent): void {
    if (e.key === "Escape" || e.code === "Escape") escapeHeld = false;
}

if (typeof window !== "undefined") {
    window.addEventListener("keydown", onEscapeCapture, true);
    window.addEventListener("keyup", onEscapeUp, true);
    window.addEventListener("blur", () => {
        escapeHeld = false;
    });
}
