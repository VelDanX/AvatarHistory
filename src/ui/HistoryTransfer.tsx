/*
 * AvatarHistory — an Equicord user plugin
 * Copyright (c) 2026 VelDanX
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { useSettings } from "@api/Settings";
import { classNameFactory } from "@utils/css";
import { useEffect, useReducer, useRef, useState } from "@webpack/common";

import { cachedBlobBytes, cachedBlobCount, cachedObjectUrlCount, history, subscribeBlobCache, subscribeHistory } from "../store";
import { exportHistoryFile, importHistoryFile } from "./lightbox/actions";

const cl = classNameFactory("vc-avh-");

type Busy = "export" | "import" | null;

const STORAGE_SETTING_PATHS = [
    "plugins.AvatarHistory.cacheBudgetMegabytes",
    "plugins.AvatarHistory.downloadConcurrency",
    "plugins.AvatarHistory.objectUrlCacheLimit",
] satisfies NonNullable<Parameters<typeof useSettings>[0]>;

function formatMb(bytes: number): string {
    return (bytes / (1024 * 1024)).toFixed(bytes >= 100 * 1024 * 1024 ? 0 : 1);
}

function StorageOverview() {
    const store = useSettings(STORAGE_SETTING_PATHS);
    const [, force] = useReducer(x => x + 1, 0);

    useEffect(() => {
        const unsubscribeHistory = subscribeHistory(force);
        const unsubscribeCache = subscribeBlobCache(force);
        return () => {
            unsubscribeHistory();
            unsubscribeCache();
        };
    }, []);

    const users = Object.keys(history).length;
    let records = 0;
    for (const entry of Object.values(history)) records += entry.records.length;

    const copies = cachedBlobCount();
    const used = cachedBlobBytes();
    const objectUrls = cachedObjectUrlCount();
    const budgetMb = Number(store.plugins.AvatarHistory.cacheBudgetMegabytes);
    const objectUrlLimit = Number(store.plugins.AvatarHistory.objectUrlCacheLimit);
    const budget = budgetMb * 1024 * 1024;
    const budgetValid = Number.isFinite(budget) && budget > 0;
    const overBudget = budgetValid && used > budget;
    const pct = budgetValid ? Math.min(100, Math.max(0, (used / budget) * 100)) : 0;

    return (
        <div
            className={cl("storage")}
            title="Local image copies are bounded by the cache budget. History records themselves are never removed by this limit."
        >
            <span className={cl("storage-line")}>
                History: <strong>{records}</strong> avatar{records === 1 ? "" : "s"} for <strong>{users}</strong> user{users === 1 ? "" : "s"}
            </span>
            <span className={cl("storage-line", overBudget && "storage-over")}>
                Local copies: <strong>{copies}</strong> · {formatMb(used)} MB
                {budgetValid ? ` of ${budgetMb} MB budget (${Math.round(pct)}%)` : ""}
                {overBudget ? " — over budget, new copies are skipped" : ""}
            </span>
            <div className={cl("storage-bar")}>
                <div
                    className={cl("storage-bar-fill", overBudget && "over")}
                    style={{ width: `${pct}%` }}
                />
            </div>
            <span className={cl("storage-line")}>
                Object URLs: <strong>{objectUrls}</strong>
                {Number.isFinite(objectUrlLimit) && objectUrlLimit > 0 ? ` of ${objectUrlLimit} cached` : ""}
            </span>
        </div>
    );
}

/** Settings block for moving the whole history out of and into the client. */
export function HistoryTransfer() {
    const [busy, setBusy] = useState<Busy>(null);
    const [busyLabel, setBusyLabel] = useState("");
    const fileInput = useRef<HTMLInputElement | null>(null);

    const onExport = async (): Promise<void> => {
        if (busy) return;
        setBusy("export");
        setBusyLabel("Exporting…");
        try {
            await exportHistoryFile((done, total) => setBusyLabel(`Exporting… ${done}/${total}`));
        } finally {
            setBusy(null);
            setBusyLabel("");
        }
    };

    const onPicked = async (e: React.FormEvent<HTMLInputElement>): Promise<void> => {
        const file = e.currentTarget.files?.[0];
        // Cleared in the same pass, so picking the very same file twice imports it twice.
        e.currentTarget.value = "";
        if (!file || busy) return;
        setBusy("import");
        setBusyLabel("Importing…");
        try {
            await importHistoryFile(file, (done, total) => setBusyLabel(`Importing… ${done}/${total}`));
        } finally {
            setBusy(null);
            setBusyLabel("");
        }
    };

    return (
        <div className={cl("transfer")}>
            <button
                type="button"
                className={cl("transfer-btn")}
                disabled={busy !== null}
                onClick={() => void onExport()}
            >
                {busy === "export" ? (busyLabel || "Exporting…") : "Export all history (JSON)"}
            </button>
            <button
                type="button"
                className={cl("transfer-btn")}
                disabled={busy !== null}
                onClick={() => fileInput.current?.click()}
            >
                {busy === "import" ? (busyLabel || "Importing…") : "Import (JSON)"}
            </button>
            <input
                ref={fileInput}
                type="file"
                accept="application/json,.json"
                className={cl("transfer-input")}
                onChange={e => void onPicked(e)}
            />
            <StorageOverview />
        </div>
    );
}
