# AvatarHistory for Equicord-2 (Discord Phoenix)

AvatarHistory plugin for [Equicord-2](https://github.com/Equicord/Equicord-2), the
native Equicord client for Discord Phoenix (`dev` branch).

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
   - per-plugin binary blob storage (`equicord.blobs`) served to GPUI as
     `equicord/avatars/...` runtime assets, plus `calc(...)` lengths, initial
     scroll offsets for centered horizontal rails and right-click node actions;
   - clickable `image` nodes and `action` handling in profile sections, profile
     sections in the full profile modal, and `image`/`scroll`/`badge`/`avatar`/
     `dot`/row/hover/action nodes in COMPONENT settings trees;
   - the unauthenticated `fetch` tunnel for Linux x86-64 (libcurl) so CDN
     probing and image comparison work there too.

   The Linux `fetch` transport links `libcurl`, so building Equicord-2 on Linux
   needs its development package (`libcurl.so` / `libcurl4-openssl-dev`).

   The patch is written against Equicord-2 `dev` commit
   `ac82571` (the snapshot tested here). Upstream `dev` already carries Linux
   REST support (`api/rest.rs`); the patch keeps the UI and blob hooks.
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

## Layout

The plugin follows the classic AvatarHistory module layout, adapted to the
Phoenix host (declarative `UiNode` trees, the `equicord` bridge and the host
patch):

```
index.ts                     # definePlugin entry: gateway, profile section, context menus
src/
  cdnUrl.ts                  # Discord CDN avatar URLs, format fallback order, size buckets
  config.ts                  # limits, budgets, timeouts, intervals
  poll.ts                    # sweep target selection and Auto poll interval math
  services.ts                # start/stop of store loading and background machinery
  settings.ts                # definePluginSettings + interval-setting migration
  tracking.ts                # shouldTrack, recording, CDN probing, sweeps, recent sync
  store/
    index.ts                 # barrel used by the rest of the plugin
    types.ts                 # AvatarRecord / UserHistory / sameHash / format helpers
    history.ts               # DataStore history, tracked set, hydration and subscriptions
    blobs.ts                 # local image copies on disk via equicord.blobs
    transfer.ts              # JSON export/import with embedded image copies
  sync/
    bgSync.ts                # background re-check scheduler, stagger and 429 backoff
    gateway.ts               # READY/USER_UPDATE/GUILD_MEMBER_*/MESSAGE_CREATE/PRESENCE_UPDATE
    image.ts                 # fetch bytes, image dimension parsing and data URLs
  contextMenu.ts             # user context / profile action / overflow menu rows
  ui/
    index.ts                 # UI barrel
    common.ts                # shared formatting, toast/redraw, image source helpers
    avatarPlaceholder.ts     # dated "Invalid image" placeholder tiles/stages
    ProfileSection.ts        # profile preview section and click handling
    TrackedUsersOverview.ts  # tracked users list component
    HistoryTransfer.ts       # export/import component and stats
    galleryStore.ts          # gallery entries, selection and paging state
    AvatarGallery.ts         # selectable gallery, storage bar and gallery window
    SettingsPage.ts          # dedicated AvatarHistory settings tab
    lightbox/
      Lightbox.ts            # full-window viewer, thumbnail rail, crop overlay
      actions.ts             # download, copy URL, crop-and-set avatar helper
patches/
  equicord2-ui-hooks.patch   # host-side overlay modal / UI / blob / settings-page hooks
```

## What this plugin does

- Tracks your own avatar, explicitly tracked users and optionally all friends.
- Captures avatar changes from gateway events: `READY`, `USER_UPDATE`,
  `GUILD_MEMBER_UPDATE`, `GUILD_MEMBERS_CHUNK`, `MESSAGE_CREATE`,
  `PRESENCE_UPDATE`.
- Stores metadata in `@api/DataStore` under the same keys as the classic plugin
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
  only a twin of the live hash is skipped like in the classic plugin.
- Removes records whose CDN URL definitively stops resolving (paced GET probes
  on startup for own history, recent sync and reset; inconclusive or network
  errors never delete anything).
- Polls tracked users through `RestAPI` and syncs your archived avatars from
  `/users/@me/avatars` when the host exposes REST. Gateway capture, profile
  capture and CDN probing keep working independently of REST.
- Re-runs the startup gap fill and recent-avatar pull when gateway `READY`
  arrives, because the plugin starts before Phoenix has its current user or
  cached friends.
- Profile section with the usual layout: "Avatar history" header, change
  count, arrow and a 4-thumbnail clickable preview that opens the gallery on
  the clicked avatar.
- Dedicated **AvatarHistory** settings page (settings sidebar → AvatarHistory),
  with the gallery, storage usage progress bar and copy/record counters, paged
  browsing of all saved avatars, an "Open window" gallery, tracked-users list,
  export/import and duplicated plugin settings. The plugin card in Plugins keeps
  the regular settings controls.
- Gallery tiles open the full-window viewer with a rail of saved avatars;
  selecting a tile is done with its checkbox for deletion (records and local
  copies are removed, and a later sighting records/re-caches the avatar again).
  The active rail thumbnail is centred; navigation uses the previous/next
  arrow buttons and the keyboard arrows only.
- Set-avatar buttons are available for any saved avatar; they open a minimal
  square crop selector (drag the square or any of its four corners to resize)
  and apply the cropped square through `equicord.images` + `PATCH /users/@me`
  (animated avatars keep their frames when encoded as GIF). The toolbar also
  has a "Choose image from computer" button: pick a local image file and crop it
  in the same viewer at full source resolution.
- Gallery tiles open the full-window viewer with a rail of the entire gallery;
  the info pill shows the owner's mini avatar and name next to the counter and
  zoom. Selected tiles can be downloaded in bulk or deleted together.
- Uses upstream Equicord-2 `settingsTab` pages (AvatarHistory is registered as
  a settings tab) and the upstream `equicord.images` API.
- Local image copies in `~/.local/share/equicord/plugins-data/avatars/<owner>/`
  (`cacheBudgetMegabytes`, `downloadConcurrency`, `objectUrlCacheLimit` settings
  mirror the classic plugin): avatars are cached when recorded or first viewed with
  the best CDN variant (`1024/512/256`), survive deleted CDN hashes, are moved
  with same-image hash rewrites, included in JSON export/import, and restored
  when re-importing an export into existing history. Records whose CDN URL and
  copy are both gone render a dated "Invalid image" placeholder.
- Full-window transparent lightbox matching the classic plugin's layout and
  actions: dark backdrop, top-left info pill (position, live zoom percentage,
  date/time with UTC offset and dimensions), centered square stage with
  Previous/Next arrow buttons, wheel zoom anchored under
  the cursor and double-click 200%/fit toggle, icon-only toolbar with tooltips
  (Set as avatar for own avatar via `PATCH /users/@me`, Download — from the local
  copy when present, Copy URL, Delete, More), horizontally scrollable
  thumbnail rail with the active thumb centered, record-scoped confirm bars
  (Delete/Clear/Set), More panel (Remember current avatar, Track/Stop tracking
  changes, Clear history for this user), right-click image menu (Set as
  avatar, Download, Copy URL, Delete), and Escape/Left/Right keyboard handling
  through the overlay key route. Async actions call `equicord.ui.redraw()`.
- Settings components: tracked users overview (avatar, name, IDs with copy,
  you/friend/manual badge, untrack button for manual users) and history
  transfer/history stats. Setting texts for `pollTracked`, `gatewaySync`,
  `pollIntervalMode` and `pollIntervalSeconds` follow the classic plugin.
- Context menu rows: Remember current avatar, Track/Stop tracking avatar
  changes (disabled when friend auto-tracking covers the user), Sync recent
  avatars from Discord and Reset avatar history (all users, confirmation) for
  the current user.
- JSON export/import in the same `version: 1` shape as the classic plugin
  (local copies are embedded in `blobs` and restored on import).

## Known host limits

- This snapshot targets Equicord-2 commit `da66399` which still left
  authenticated `RestAPI` disabled on Linux. Upstream Equicord-2 `dev`
  (`origin/dev`, commit `fb41c81` and earlier) now has Linux `RestAPI` enabled
  (`cfg(any(windows, target_os = "macos", target_os = "linux"))`), so rebasing
  the host patch onto current `dev` will enable background API re-checks,
  `/users/@me/avatars` sync and the REST paths there. CDN probing and same-image
  comparison already work on Linux x86-64 through the patch's native Rust fetch
  tunnel; on hosts with `RestAPI` those REST paths work normally.
- Local copies are plain files served through the artwork asset hook rather
  than DOM object URLs; the object-URL cache setting is shown for parity and
  tracks recently rendered local paths. WebP data URLs are not converted to
  PNG for Set avatar.
- The lightbox supports drag panning and edge-click navigation; backdrop blur,
  rail edge fades, native context menus and hover/zoom transitions are still
  host-limited. More and the image menu open inline panels.
- Lightbox keyboard shortcuts rely on the host patch's Linux overlay key route;
  on other hosts they need the `equicord:keydown` event.
- The overlay modal, `vw`/`vh`/`calc`/`fitSquare` styles, scroll offsets,
  wheel/key routing, blob assets, UI node extensions and `ui.redraw()` need the
  host patch above until Equicord-2 grows those node features itself.
- The plugin stores history metadata in the JSON DataStore and local copies under `plugins-data/avatars/`; no cloud sync.
- Multi-account Phoenix: the loader exposes one global `currentUser` (`state.me`, overwritten by the last account's `READY`). `trackSelf`, the lightbox's "Set as avatar" and profile self-checks can therefore target a background account instead of the active window until the loader exposes active-account scoping.

## Checks

- `pnpm --dir plugins run check` and `pnpm --dir plugins run bundle`.
- The mock-host test exercises gateway capture, same-image hash replacement,
  duplicate-hash twin skip, image dimension parsing, profile section and
  lightbox actions, wheel/double-click zoom, delete/clear confirmations,
  context-menu rows and the tracked-users overview.
- Live Phoenix verification covers the overlay lightbox layout, profile preview,
  wheel and double-click zoom, menu/navigation actions, confirm bars, Escape
  handling and the settings tracked-users/transfer components; the regular
  UI behavior matches the Equicord plugin.
