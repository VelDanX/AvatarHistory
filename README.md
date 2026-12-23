# AvatarHistory for Equicord-2 (Discord Phoenix)

TypeScript plugin port of the web plugin for
[Equicord-2](https://github.com/Equicord/Equicord-2) (`dev` branch).

## Install

1. Apply `patches/equicord2-ui-hooks.patch` to the Equicord-2 checkout. It adds:

   - a full-window overlay mode for plugin modals (`overlay: true`), with
     `vw`/`vh` lengths, `fitSquare` viewport sizing, absolute/percentage layout,
     border widths, opacity, tooltipped icon buttons, and raw view rendering
     without the native modal frame;
   - routing of platform scroll-wheel events and Linux x86-64 Escape/arrow keys
     to the open overlay modal;
   - `equicord.ui.redraw()` (`redrawUi`) so settings components refresh after
     async actions;
   - clickable `image` nodes and `action` handling in profile sections, profile
     sections in the full profile modal, and `image`/`scroll`/`badge`/`avatar`/
     `dot`/row/hover/action nodes in COMPONENT settings trees;
   - the unauthenticated `fetch` tunnel for Linux x86-64 (libcurl) so CDN
     probing and image comparison work there too.

   The Linux `fetch` transport links `libcurl`, so building Equicord-2 on Linux
   needs its development package (`libcurl.so` / `libcurl4-openssl-dev`).

   The patch is written against Equicord-2 commit
   `da66399dfdd6b77b1893fb5c56263cb03041c43f` (the snapshot tested here).
   Newer Equicord-2 `dev` snapshots moved the REST/fetch code and already carry
   their own Linux transport; rebase the UI hunks onto them if you update the
   loader.
2. Copy this plugin directory into the Equicord-2 checkout as
   `plugins/avatarHistory/`, then build:

   ```sh
   pnpm --dir plugins run check
   pnpm --dir plugins run bundle
   cargo build --release
   cp dist/plugins/avatarHistory.js ~/.local/share/equicord/plugins/
   ```

   A release build embeds `dist/plugins/avatarHistory.js` into
   `libequicord.so`, so run `cargo build --release` again after every plugin
   bundle. (With the `dev` feature the loader also reads
   `~/.local/share/equicord/plugins/` and reloads on file changes.)
3. Run Phoenix with the Equicord-2 loader (on Linux
   `LD_PRELOAD=target/release/libequicord.so discord-phoenix` or
   `target/release/equicord-inject target/release/libequicord.so /path/to/discord-phoenix`).
   Enable the plugin in Equicord settings; the log is
   `~/.local/share/equicord/equicord.log`.

Use a Phoenix build the Equicord-2 locators know: the pinned canary
`2.0.101700` (ELF build-id `2180a002f939fee877cd86b89ceb35515a019651`). Other
builds can fail to locate the settings tab or profile hooks and then show no
image nodes or sections.

## What this port does

- Tracks your own avatar, explicitly tracked users and optionally all friends.
- Captures avatar changes from gateway events: `READY`, `USER_UPDATE`,
  `GUILD_MEMBER_UPDATE`, `GUILD_MEMBERS_CHUNK`, `MESSAGE_CREATE`,
  `PRESENCE_UPDATE`.
- Stores metadata in `@api/DataStore` under the same keys as the web plugin
  (`vc-avh-history`, `vc-avh-tracked`, history version 2).
- Probes avatars on the CDN with `fetch` GET requests of the 256 px variant
  when the host supports it (Linux x86-64 through the patch's native Rust
  libcurl tunnel), walking gif/webp/png and archived/plain URLs. It validates
  the hash, records the format that actually exists, its dimensions parsed
  from the PNG/GIF/WebP header and payload byte size; when `fetch` is
  unavailable it logs one line and records optimistically.
- Compares the actual 256 px CDN bytes when an event carries a new avatar hash
  (for example a `USER_UPDATE` caused by a banner/nickname change where only
  the hash differs) with the stored current avatar. If the picture is
  identical, it replaces the current record's hash in place instead of adding
  a duplicate history entry; the newest `/users/@me/avatars` entry that is
  only a twin of the live hash is skipped like in the web plugin.
- Removes records whose CDN URL definitively stops resolving (paced GET probes
  on startup for own history, recent sync and reset; inconclusive or network
  errors never delete anything).
- Polls tracked users through `RestAPI` and syncs your archived avatars from
  `/users/@me/avatars` when the host exposes REST. Equicord-2 on Linux has no
  authenticated `RestAPI` yet, so those paths stop after one clear log line;
  gateway capture, profile capture and CDN probing keep working.
- Re-runs the startup gap fill and recent-avatar pull when gateway `READY`
  arrives, because the plugin starts before Phoenix has its current user or
  cached friends.
- Profile section with the reference layout: "Avatar history" header, change
  count, arrow and a 4-thumbnail clickable preview that opens the gallery on
  the clicked avatar.
- Full-window transparent lightbox matching the web plugin's layout and
  actions: dark backdrop, top-left info pill (position, live zoom percentage,
  date/time with UTC offset and dimensions), centered square stage with
  Previous/Next arrow buttons, wheel zoom anchored under
  the cursor and double-click 200%/fit toggle, icon-only toolbar with tooltips
  (Set as avatar for own avatar via `PATCH /users/@me`, Download, Copy URL,
  Delete, More), active-centered thumbnail rail, record-scoped confirm bars
  (Delete/Clear/Set), More panel (Remember current avatar, Track/Stop tracking
  changes, Clear history for this user), and Escape/Left/Right keyboard
  handling through the overlay key route. Async actions call
  `equicord.ui.redraw()`.
- Settings components: tracked users overview (avatar, name, IDs with copy,
  you/friend/manual badge, untrack button for manual users) and history
  transfer/history stats. Setting texts for `pollTracked`, `gatewaySync`,
  `pollIntervalMode` and `pollIntervalSeconds` follow the web plugin.
- Context menu rows: Remember current avatar, Track/Stop tracking avatar
  changes (disabled when friend auto-tracking covers the user), Sync recent
  avatars from Discord and Reset avatar history (all users, confirmation) for
  the current user.
- JSON export/import in the same `version: 1` shape as the web plugin
  (metadata only; no local image blobs in this host).

## Known host limits

- Equicord-2 on Linux has no authenticated `RestAPI` yet, so background API
  re-checks, `/users/@me/avatars` sync, REST fallback for Remember current
  avatar and Set avatar are unavailable there. CDN probing and same-image
  comparison work on Linux x86-64 through the patch's native Rust fetch
  tunnel; on hosts with `RestAPI` those REST paths work normally.
- No local image blobs or object URLs: Equicord-2 has no DOM/canvas and no
  blob URLs, so history is metadata-only and images are loaded from Discord
  CDN URLs by Phoenix. WebP data URLs are not converted to PNG for Set avatar
  either.
- The lightbox does not yet support drag panning, edge-click navigation,
  right-click image context menus or backdrop blur. More opens an inline panel
  instead of a native context menu, and hover/zoom transitions are instantaneous.
- Lightbox keyboard shortcuts rely on the host patch's Linux overlay key route;
  on other hosts they need the `equicord:keydown` event.
- The overlay modal, `vw`/`vh`/`fitSquare` styles, wheel/key routing, UI node
  extensions and `ui.redraw()` need the host patch above until Equicord-2
  grows those node features itself.
- The plugin stores metadata only in the JSON DataStore; no cloud sync.

## Checks

- `pnpm --dir plugins run check` and `pnpm --dir plugins run bundle`.
- The mock-host test exercises gateway capture, same-image hash replacement,
  duplicate-hash twin skip, image dimension parsing, profile section and
  lightbox actions, wheel/double-click zoom, delete/clear confirmations,
  context-menu rows and the tracked-users overview.
- Live Phoenix verification covers the overlay lightbox layout, profile preview,
  wheel and double-click zoom, menu/navigation actions, confirm bars, Escape
  handling and the settings tracked-users/transfer components; the regular
  Equicord web plugin remains the UI reference.
