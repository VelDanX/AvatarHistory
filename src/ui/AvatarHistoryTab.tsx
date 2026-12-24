/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vencord & Equicord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSettingHidden } from "@api/PluginManager";
import { useSettings } from "@api/Settings";
import ErrorBoundary from "@components/ErrorBoundary";
import { OptionComponentMap } from "@components/settings/tabs/plugins/components";
import { classNameFactory } from "@utils/css";
import { debounce } from "@shared/debounce";
import { OptionType } from "@utils/types";

import { React } from "@webpack/common";

import { settings } from "../settings";
import { AvatarGallerySection } from "./AvatarGallery";
import { HistoryTransfer } from "./HistoryTransfer";
import { TrackedUsersOverview } from "./TrackedUsersOverview";

const cl = classNameFactory("vc-avh-");
const SETTINGS_PATHS = ["plugins.AvatarHistory.*"] satisfies NonNullable<Parameters<typeof useSettings>[0]>;

function PluginSettingsRows() {
    const store = useSettings(SETTINGS_PATHS);
    const pluginSettings = (store.plugins as Record<string, any>).AvatarHistory;

    return (
        <div className="vc-plugins-settings">
            {(Object.entries(settings.def) as [string, any][]).map(([key, setting]) => {
                if (setting.type === OptionType.CUSTOM || setting.type === OptionType.COMPONENT) return null;
                if (isSettingHidden(settings, setting)) return null;
                const Component = OptionComponentMap[setting.type];
                if (!Component) return null;

                function onChange(newValue: any) {
                    const option = settings.def[key];
                    if (!option || option.type === OptionType.CUSTOM) return;
                    pluginSettings[key] = newValue;
                }

                return (
                    <ErrorBoundary noop key={key}>
                        <Component
                            id={key}
                            setting={setting}
                            onChange={debounce(onChange)}
                            pluginSettings={pluginSettings}
                            definedSettings={settings}
                            closePluginSettings={() => { }}
                        />
                    </ErrorBoundary>
                );
            })}
        </div>
    );
}

export function AvatarHistorySettingsTab() {
    return (
        <div className={cl("tab")}>
            <div className={cl("tab-head")}>
                <span className={cl("tab-title")}>Avatar History</span>
                <span className={cl("tab-subtitle")}>Browse saved avatars, storage usage, tracked users and plugin settings.</span>
            </div>

            <section className={cl("tab-section")}>
                <AvatarGallerySection viewable />
            </section>

            <section className={cl("tab-section")}>
                <h3 className={cl("tab-section-title")}>Tracked users</h3>
                <p className={cl("tab-section-subtitle")}>Users whose avatar changes are saved automatically or manually.</p>
                <TrackedUsersOverview />
            </section>

            <section className={cl("tab-section")}>
                <h3 className={cl("tab-section-title")}>Transfer</h3>
                <p className={cl("tab-section-subtitle")}>Export or import the full avatar history.</p>
                <HistoryTransfer />
            </section>

            <section className={cl("tab-section")}>
                <h3 className={cl("tab-section-title")}>Settings</h3>
                <p className={cl("tab-section-subtitle")}>These settings are also available from the plugin card in Plugins.</p>
                <PluginSettingsRows />
            </section>
        </div>
    );
}
