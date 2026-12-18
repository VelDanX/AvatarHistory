# Porting notes: Equicord/Vencord, Sunbird and Discord Phoenix

The plugin is intentionally split along host boundaries so the same history
model can be reused if Vencord or Equicord gets a Discord Phoenix host later,
not only through Sunbird's JavaScript runtime.

## Host-independent core

These modules contain no `@webpack`, React, DOM or `phoenix` references and are
the reusable part for any future host adapter:

- `src/cdnUrl.ts` — Discord CDN URLs, format fallback order and size buckets.
- `src/config.ts` — limits, budgets, timeouts, intervals.
- `src/poll.ts` — sweep target selection and Auto poll interval math.
- `src/store/types.ts` — `AvatarRecord`, `UserHistory`, storage keys,
  `sameHash`, record shape.
- `src/store/transfer.ts` logic — import validation/sanitization and export
  shape (`version: 1`, `users`, `blobs`).
- `src/sync/ownRequests.ts` — own-request ledger (clock via `src/compat.ts`).
- `src/compat.ts` — host feature detection and timer/monotonic helpers.

The export JSON format and IndexedDB keys are documented in the main README;
the Sunbird port stores the same `AvatarRecord` / `users` shape in
`phoenix.storage` (`state` key).

## Host adapter boundary

Everything below is host-specific and should be implemented by an adapter
rather than duplicated in the core:

| Capability | Equicord/Vencord (web) | Sunbird (Phoenix) | Future Vencord/Equicord on Phoenix |
| --- | --- | --- | --- |
| Events | `FluxDispatcher` (`USER_UPDATE`, `GUILD_MEMBER_UPDATE`, `MESSAGE_CREATE`, `PRESENCE_UPDATES`) | `phoenix.gateway` + `phoenix.on` | Adapter from the Phoenix host's event bus into the same "avatar seen" callback |
| REST | `RestAPI.get` / `patch` | `phoenix.discord.get` (read) | Host HTTP client; same endpoints (`/users/:id`, `/users/@me/avatars`, `PATCH /users/@me`) |
| Persistent state | `@api/DataStore` (IndexedDB) + blob keys | `phoenix.storage` JSON | KV store; blobs if the host exposes binary storage |
| Settings | `definePluginSettings` + React components | `phoenix.settings.define` | Host settings schema + optional custom settings page |
| Profile UI | `ProfileSectionsAPI` React section + lightbox modal | `phoenix.ui.addProfileTab` blocks + `addUserPanel` mini viewer | Profile section/tab or native page; lightbox/rail primitives |
| Menus | Context menu patches | `phoenix.ui.addMenuAction` | Host context menu adapter |
| Image handling | `<img>`, `Blob`, object URLs, canvas, IndexedDB blobs | CDN image URLs only (no binary fetch/FS) | Host image cache if available; otherwise URL-only history |
| Passive DOM capture | `MutationObserver` + `performance` resource timing | none (QuickJS has no DOM) | Only if the host exposes DOM/resource events; otherwise gateway + REST sweep |

## Current ports

- **Equicord/Vencord (web):** the TypeScript plugin in `src/` + `index.tsx`,
  built through the Equicord build. Host-bound imports are `@webpack/common`,
  `@api/DataStore`, `@api/Settings`, `@api/ProfileSections`, React/DOM/CSS.
- **Sunbird:** `phoenix/avatarHistory.js` standalone JS with the `// @...`
  manifest; uses only `phoenix` API. It keeps metadata history, gateway/REST
  tracking, profile tab (lightbox + rail), desktop `addUserPanel` viewer,
  settings buttons, JSON export/import; local blobs and set-as-avatar are
  omitted because Sunbird JS has no binary response/filesystem access.
- **Future Vencord/Equicord Phoenix host:** if it runs TypeScript/JS plugins,
  bundle the host-independent core above with a thin adapter that provides the
  capabilities in the table. If it ports plugins to Rust, the record model,
  storage/export format and polling/CDN rules above are the specification.

## Compatibility guards

The Sunbird adapter feature-detects optional APIs so older Phoenix/Sunbird
builds do not crash: `phoenix.here?()`, `discord.me()`, `ui.addUserPanel`,
`ui.addProfileTab`, `ui.addMenuAction`, `ui.choose`, `ui.copy`, `onUnload` and
optional gateway events. The Equicord adapter guards DOM/performance/timers via
`src/compat.ts` and `src/sync/sniffer.ts` so the core can load in a narrower
runtime without DOM support.
