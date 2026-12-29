/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@utils/Logger";

import { BLOB_FETCH_TIMEOUT_MS } from "../config";

const log = new Logger("AvatarHistory");

const MIME_EXTENSIONS: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/bmp": "bmp",
    "image/svg+xml": "svg",
};

const PASTE_TIMEOUT_MS = 500;
const CLIPBOARD_API_TIMEOUT_MS = 1000;

function isImageFile(file: File | null | undefined): file is File {
    if (!file || !file.size) return false;
    if (file.type.startsWith("image/")) return true;
    return /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name);
}

function fileFromBlob(blob: Blob, typeHint?: string): File {
    const type = blob.type || typeHint || "image/png";
    const ext = MIME_EXTENSIONS[type.toLowerCase()] ?? "png";
    return new File([blob], `clipboard.${ext}`, { type });
}

function imageFromDataTransfer(data: DataTransfer | null): File | null {
    if (!data) return null;
    for (const item of Array.from(data.items ?? [])) {
        if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
        const file = item.getAsFile();
        if (isImageFile(file)) return file;
    }
    for (const file of Array.from(data.files ?? [])) {
        if (isImageFile(file)) return file;
    }
    return null;
}

async function readViaClipboardApi(): Promise<File | null> {
    if (typeof navigator === "undefined" || !navigator.clipboard?.read) return null;
    // A permission prompt that is never answered must not leave the crop flow
    // hanging forever; fall through to the paste-event path after the timeout.
    const items = await Promise.race([
        navigator.clipboard.read(),
        new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error("Clipboard read timed out")), CLIPBOARD_API_TIMEOUT_MS);
        })
    ]);
    for (const item of items) {
        const type = item.types.includes("image/png")
            ? "image/png"
            : item.types.find(t => t.startsWith("image/"));
        if (!type) continue;
        const blob = await item.getType(type);
        if (blob.size > 0) return fileFromBlob(blob, type);
    }
    return null;
}

/** Reads clipboard image via a temporary paste target. On Discord desktop
 *  `navigator.clipboard.read()` is refused by the client's permission handler,
 *  but the preload's paste command delivers the clipboard to the focused
 *  editable element and exposes the image through the paste event. */
function readViaPasteEvent(): Promise<File | null> {
    return new Promise(resolve => {
        if (typeof document === "undefined" || !document.body) {
            resolve(null);
            return;
        }
        let settled = false;
        const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const host = document.createElement("div");
        host.contentEditable = "true";
        host.tabIndex = -1;
        host.setAttribute("aria-hidden", "true");
        host.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;overflow:hidden;pointer-events:none;";

        const focusHost = (): void => {
            try {
                host.focus({ preventScroll: true });
            } catch {
                host.focus();
            }
        };

        const finish = (file: File | null): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            clearTimeout(triggerTimer);
            // Capture on window, not on the hidden host itself: the context
            // menu can restore focus to its trigger after the paste command has
            // been asked for. If the event lands on that element, the host-only
            // listener missed it and the whole read waited out the timeout.
            window.removeEventListener("paste", onPaste, true);
            host.remove();
            if (previousFocus?.isConnected) {
                try {
                    previousFocus.focus({ preventScroll: true });
                } catch { }
            }
            resolve(file);
        };

        const onPaste = (e: ClipboardEvent): void => {
            e.preventDefault();
            e.stopImmediatePropagation();
            finish(imageFromDataTransfer(e.clipboardData));
        };

        const timer = setTimeout(() => finish(null), PASTE_TIMEOUT_MS);
        window.addEventListener("paste", onPaste, true);
        document.body.appendChild(host);
        focusHost();

        // The context menu that started this read restores focus to its trigger
        // as it closes, so refocus the hidden target once the click has settled
        // and only then ask Discord to run its native paste command.
        const triggerTimer = setTimeout(() => {
            if (settled) return;
            focusHost();
            let triggered = false;
            try {
                if (typeof DiscordNative !== "undefined" && typeof DiscordNative.clipboard?.paste === "function") {
                    void Promise.resolve(DiscordNative.clipboard.paste()).catch(() => finish(null));
                    triggered = true;
                } else {
                    triggered = document.execCommand("paste");
                }
            } catch {
                triggered = false;
            }
            if (!triggered) finish(null);
        }, 0);
    });
}

/** Reads the first image in the system clipboard, or null when there is none. */
export async function readClipboardImage(): Promise<File | null> {
    if (typeof DiscordNative !== "undefined" && typeof DiscordNative.clipboard?.paste === "function") {
        return readViaPasteEvent();
    }
    try {
        const direct = await readViaClipboardApi();
        if (direct) return direct;
    } catch (e) {
        log.debug("Clipboard image read failed", e);
    }
    return readViaPasteEvent();
}

async function toPngBlob(blob: Blob): Promise<Blob> {
    const mime = (blob.type || "").toLowerCase().split(";")[0].trim();
    if (mime === "image/png") return blob;
    const url = URL.createObjectURL(blob);
    try {
        const img = new Image();
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Image decode timed out")), BLOB_FETCH_TIMEOUT_MS);
            img.onload = () => {
                clearTimeout(timer);
                resolve();
            };
            img.onerror = () => {
                clearTimeout(timer);
                reject(new Error("Could not decode image"));
            };
            img.src = url;
        });
        const canvas = document.createElement("canvas");
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Could not create canvas context");
        ctx.drawImage(img, 0, 0);
        return await new Promise<Blob>((resolve, reject) => {
            canvas.toBlob(png => png ? resolve(png) : reject(new Error("Could not encode image")), "image/png");
        });
    } finally {
        URL.revokeObjectURL(url);
    }
}

/** Copies an image to the system clipboard as PNG. */
export async function copyImageToClipboard(blob: Blob, sourceUrl: string): Promise<void> {
    const png = await toPngBlob(blob);
    const bytes = await png.arrayBuffer();
    if (typeof VesktopNative !== "undefined" && typeof VesktopNative.clipboard?.copyImage === "function") {
        await VesktopNative.clipboard.copyImage(bytes, sourceUrl);
        return;
    }
    if (typeof DiscordNative !== "undefined" && typeof DiscordNative.clipboard?.copyImage === "function") {
        await DiscordNative.clipboard.copyImage(bytes, sourceUrl);
        return;
    }
    if (typeof navigator !== "undefined" && navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
        return;
    }
    throw new Error("Image clipboard is not supported");
}
