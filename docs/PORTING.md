# Porting notes: Discord Phoenix (native Rust client)

Research snapshot: 2026-12-18. This plugin (the Equicord/Vencord web build) is
the reference implementation. The host-independent parts below are reusable if
Vencord or Equicord gains a Phoenix host. This plugin remains the reference
implementation.

## How the ecosystem currently ports mods to Phoenix

- **Equicord-2 (`Equicord/Equicord-2`, `dev` branch)** is the real Equicord
  Phoenix port: a native Rust loader injected into Phoenix with an embedded
  QuickJS bridge that runs TypeScript plugins from `plugins/<name>/index.ts`.
  Plugins look like Equicord plugins (`definePlugin`, `definePluginSettings`,
  `@api/*`, `@utils/*`), backed by an `equicord` global typed in
  `crates/equicord-loader/equicord.d.ts`:
  - **No Webpack/React/DOM/Flux.** UI is a declarative `UiNode` tree
    (`stack`, `row`, `card`, `scroll`, `text`, `button`, `image`, `avatar`,
    `input`, etc.) used by `openModal`, `COMPONENT` settings and
    `renderProfileSection`/`addProfileSection`; context menus are row lists.
  - **State and APIs:** `@api/DataStore` (JSON KV store), `definePluginSettings`
    (same option types as Equicord, including `COMPONENT` with `render() ->
    UiNode` and `onAction`), `RestAPI`, gateway listeners/interceptors,
    `UserStore`/`RelationshipStore`/`PresenceStore`/etc. stores, `@api/Files`
    (`pickJson`/`saveJson`), context menus, commands, notifications, styles.
  - **Platform status (README/docs at snapshot):** Windows is furthest along;
    Linux has plugins, gateway events and settings pages, but message hooks,
    REST, toasts, typing hook and devtools are not ported yet; macOS only
    attaches. A plugin that needs missing hook/API support requires Rust work
    in the loader first (`@utils/native` exports an optional native function).
  - Phoenix plugins cannot be copied 1:1 from Equicord web: only what the
    loader exposes is available; DOM/Webpack/React/Canvas patching is
    unsupported.
- **Vencord upstream** has no official Phoenix support: the feature request
  (Vendicated/Vencord#4890) was closed as "no"; a community PR (#4893,
  experimental Windows native Phoenix target) was closed unmerged. Community
  options are local HTTPS proxy mods (e.g. Ashcord, Ferrocord — traffic-only,
  no UI), native loaders (e.g. EndcordPhoenix, InfCord, Phencord), and
  Sunbird JS plugins with Equicord compatibility shims/ported subsets
  (e.g. Sablinova/equicord-sunbird, ShinyUmbreonn/sunbird-equicord-plugins).
- **Sunbird** (`sunbird-tools/sunbird`) runs JavaScript plugins in QuickJS via a
  `phoenix` object (`crates/runtime/phoenix.d.ts`), and Rust plugins as WASM.
  It has an optional plugin UI (`addProfileTab`, `addUserPanel`, etc.) but no
  DOM/binary fetch; compatibility shims map a subset of Equicord APIs onto it.

## Host-independent core of this plugin

These modules contain no `@webpack`, React, DOM or host-specific references and
can be bundled into a future Equicord-2/Vencord-Phoenix plugin:

- `src/cdnUrl.ts` — Discord CDN URLs, format fallback order and size buckets.
- `src/config.ts` — limits, budgets, timeouts, intervals.
- `src/poll.ts` — sweep target selection and Auto poll interval math.
- `src/store/types.ts` — `AvatarRecord`, `UserHistory`, storage keys,
  `sameHash`, record shape.
- `src/store/transfer.ts` logic — import validation/sanitization and export
  shape (`version: 1`, `users`, `blobs`).
- `src/sync/ownRequests.ts` — own-request ledger (clock via `src/compat.ts`).
- `src/compat.ts` — host feature detection and timer/monotonic helpers.

Useful directly on Equicord-2:

- `@api/DataStore` has the same role as the web plugin's DataStore for JSON
  records (`vc-avh-history`, `vc-avh-tracked`); verify binary/blob storage
  limits before porting local image copies.
- `definePluginSettings` keeps `OptionType`/`store` semantics, so most settings
  and migration logic carry over; `COMPONENT` becomes `render() -> UiNode` and
  `onAction` instead of React.
- `@utils/modal` `openModal({ title, body, footer, onAction })` accepts a
  `UiNode` tree with `scroll`, `row`, `card`, `image`, `avatar` and buttons —
  enough to rebuild the lightbox + thumbnail rail instead of the web React
  modal. `confirmAction` replaces `Alerts.show`.
- `addProfileSection(id, render, priority)` returns `UiNode` (avatar/row/card),
  which maps to the profile section preview; context menus use
  `contextMenus: { "user-context"(children, ctx) { ... } }` and rows with
  `onClick`, replacing Vencord menu items.
- `RestAPI` + gateway events replace `RestAPI`/`FluxDispatcher` for
  `/users/:id`, `/users/@me/avatars`, `PATCH /users/@me` and live events once
  the host exposes them (currently Windows-first on Equicord-2).

What needs a host adapter or native work:

| Capability | Equicord/Vencord web | Equicord-2 / Phoenix |
| --- | --- | --- |
| Events | `FluxDispatcher` (`USER_UPDATE`, `GUILD_MEMBER_UPDATE`, `MESSAGE_CREATE`, `PRESENCE_UPDATES`) | gateway manifest hooks / `addGatewayListener` (event coverage depends on loader; raw Discord payloads) |
| REST | `RestAPI.get` / `patch` | `RestAPI` (Windows only at snapshot on Equicord-2; Linux not ported yet) |
| Persistent state | IndexedDB DataStore + blob keys | `@api/DataStore` JSON store; blob/binary support to verify; fallback metadata-only history |
| Settings | `definePluginSettings` + React components | same API; `COMPONENT` returns `UiNode` tree |
| Profile UI | React section + lightbox modal | `UiNode` profile section + `openModal` lightbox/rail (`image`/`avatar`/`row`/`scroll`/buttons) |
| Menus | Context menu patches | `contextMenus` patches with row objects |
| Image handling | `<img>`, `Blob`, object URLs, canvas (webp→png), IndexedDB blobs | CDN URLs in `image`/`avatar` nodes; `fetch`/binary+canvas/set-avatar require loader support or native function |
| Passive DOM capture | `MutationObserver` + `performance` resource timing | none (native client, no DOM); gateway + REST sweep only |

## Suggested port order to Equicord-2

1. Reuse the pure core (record model, CDN URLs, poll math, import validation)
   and bundle it as a plugin under `plugins/avatarHistory/index.ts` using
   Equicord-2's `definePlugin`; keep `isVencord: true`/`isModified` flags only
   if rules require them.
2. Port settings via `definePluginSettings`; replace React settings widgets and
   the lightbox/rail with `UiNode` trees in `COMPONENT`/`openModal`.
3. Wire gateway listeners and `RestAPI` sweep/recent sync; guard missing
   platform features (REST/fetch are Windows-first at snapshot) and keep the
   DOM sniffer Equicord-web-only.
4. Add local image copies / set-as-avatar only if Equicord-2 exposes binary
   DataStore/fetch or add a small Rust native function for saving a base64 data
   URL / PATCH avatar.
5. Test on a running Equicord-2 Phoenix build before claiming support; current
   status is research only.

## Equicord-2 port status (implemented in `equicord2/avatarHistory/`)

The port is now in `equicord2/avatarHistory/` (copy it into Equicord-2 as
`plugins/avatarHistory/`, build with `pnpm --dir plugins run bundle`). It is a
TS QuickJS plugin using `definePlugin`, `definePluginSettings`, `DataStore`,
gateway listeners, `RestAPI`, `openModal`/`UiNode`, profile section factory and
context menu rows. `equicord2/README.md` has build steps and behavior notes.

Verified on Linux (Equicord-2 `dev`; Phoenix canary 2.0.101700, ELF build-id
`2180a002f939fee877cd86b89ceb35515a019651`, one of the builds pinned in
Equicord-2's `tests/pins`):
- plugin loads and starts through the dev loader; `DataStore` schema v2 loads,
  persists and survives reload without duplicating the current avatar;
- `READY` / startup self-capture records the current avatar;
- `USER_UPDATE` gateway capture, A -> B -> A ordering and flush on stop were
  verified with Equicord-2's bridge test rig;
- profile section and COMPONENT settings nodes validate against the host's
  UiNode checks; profile copy action produced the expected CDN URL;
- on Linux Equicord-2 logs `RestAPI is not available on this platform yet`;
  the port detects it once, disables REST sweep/recent sync and keeps gateway
  and store capture active. CDN probing uses `fetch` with a HEAD request and
  falls back to optimistic recording when unavailable.

Still host-dependent:
- `fetch`/`RestAPI` and context menus on Linux await Equicord-2 work; the
  plugin guards and degrades cleanly until then.
- Local image copies and `Set avatar` need loader/blob support or a Rust native
  helper (image conversion + REST PATCH); not part of this port yet.
- Modal/profile image rendering and the Equicord settings tab need the loader's
  GPUI hooks to match the Phoenix build. Phoenix 2.0.101321 (the older installed
  build) logged `settings section window and context missing` and `images off`;
  switching to the pinned canary 2.0.101700 installed the Equicord section,
  profile-section hooks, context menus and raster images cleanly. On Linux
  `RestAPI`/`fetch` remain unavailable on either build.
