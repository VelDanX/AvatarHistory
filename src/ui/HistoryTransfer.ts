/*
 * AvatarHistory — Equicord-2 (Discord Phoenix) plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { log } from "@utils/Logger";

import { exportHistoryToFile, importHistoryFromFile } from "../store";
import { cacheBudgetBytes, cachedBlobBytes, cachedBlobCount, cachedObjectPathCount, objectUrlCacheLimit } from "../store";
import { formatMb, historyStats, redrawSettings, toast } from "./common";
import { GALLERY_BRAND } from "./galleryStore";

let transferBusy: "export" | "import" | null = null;

export function renderTransfer(): Equicord.UiNode {
    const stats = historyStats();
    const copies = cachedBlobCount();
    const used = cachedBlobBytes();
    const budgetBytes = cacheBudgetBytes();
    const budgetMb = Math.round(budgetBytes / (1024 * 1024));
    const overBudget = budgetBytes > 0 && used > budgetBytes;
    const pct = budgetBytes > 0 ? Math.min(100, Math.max(0, (used / budgetBytes) * 100)) : 0;
    const objectUrls = cachedObjectPathCount();
    const objectUrlLimit = objectUrlCacheLimit();
    return {
        type: "stack",
        gap: 8,
        children: [
            {
                type: "row",
                gap: 8,
                wrap: true,
                children: [
                    {
                        type: "button",
                        id: "avh-transfer-export",
                        label: transferBusy === "export" ? "Exporting…" : "Export all history (archive)",
                        variant: "secondary",
                        action: "export",
                        disabled: transferBusy !== null
                    },
                    {
                        type: "button",
                        id: "avh-transfer-import",
                        label: "Import (archive)",
                        variant: "secondary",
                        action: "import",
                        disabled: transferBusy !== null
                    }
                ]
            },
            {
                type: "stack",
                gap: 3,
                padding: 8,
                paddingX: 10,
                radius: 8,
                background: "#ffffff0d",
                children: [
                    {
                        type: "text",
                        text: `History: ${stats.records} avatar${stats.records === 1 ? "" : "s"} for ${stats.users} user${stats.users === 1 ? "" : "s"}`,
                        size: 12,
                        color: "muted"
                    },
                    {
                        type: "text",
                        text: `Local copies: ${copies} · ${formatMb(used)} MB of ${budgetMb} MB budget (${Math.round(pct)}%)${overBudget ? " — over budget, new copies are skipped" : ""}`,
                        size: 12,
                        color: overBudget ? "danger" : "muted"
                    },
                    {
                        type: "stack",
                        width: "100%",
                        height: 6,
                        radius: 3,
                        background: "#ffffff1a",
                        overflowHidden: true,
                        children: [
                            {
                                type: "stack",
                                width: `${pct}%`,
                                height: 6,
                                radius: 3,
                                background: overBudget ? "#f23f43" : GALLERY_BRAND,
                                children: []
                            }
                        ]
                    },
                    {
                        type: "text",
                        text: `Object URLs: ${objectUrls} of ${objectUrlLimit} cached`,
                        size: 12,
                        color: "muted"
                    }
                ]
            }
        ]
    };
}

async function runExport(): Promise<void> {
    if (transferBusy) return;
    transferBusy = "export";
    redrawSettings();
    try {
        await exportHistoryToFile();
    } catch (e) {
        log.warn("Export avatar history failed", e);
        toast("Failed to export avatar history", "critical");
    } finally {
        transferBusy = null;
        redrawSettings();
    }
}

async function runImport(): Promise<void> {
    if (transferBusy) return;
    transferBusy = "import";
    redrawSettings();
    try {
        const count = await importHistoryFromFile();
        if (count === null) return;
        toast(
            count > 0 ? `Imported ${count} record${count === 1 ? "" : "s"}` : "No new records in file",
            count > 0 ? "success" : "info"
        );
    } catch (e) {
        log.warn("Import avatar history failed", e);
        const reason = e instanceof Error ? e.message : "";
        toast(reason ? `Failed to import: ${reason}` : "Failed to import avatar history", "critical");
    } finally {
        transferBusy = null;
        redrawSettings();
    }
}

export function handleTransferAction(action: string): void {
    if (action === "export") {
        void runExport();
        return;
    }
    if (action === "import") {
        void runImport();
    }
}
