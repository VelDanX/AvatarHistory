# AvatarHistory for Equicord-2 (Discord Phoenix)

TypeScript plugin port of the web plugin for
[Equicord-2](https://github.com/Equicord/Equicord-2) (`dev` branch).

## Install

1. Apply `patches/equicord2-ui-hooks.patch` to the Equicord-2 checkout. It adds:

   - clickable `image` nodes and `action` handling to profile sections,
     profile sections in the full profile modal, plus horizontal scroll support
     for lightbox rails;
   - image nodes in COMPONENT settings trees;
   - the unauthenticated `fetch` tunnel for Linux x86-64 (libcurl) so CDN
     probing works there too.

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

   A release build embeds `dist/plugins/avatarHistory.js`; with the `dev`
   feature the loader also reads `~/.local/share/equicord/plugins/` and reloads
   on file changes.
3. Run Phoenix with the Equicord-2 loader (on Linux
   `LD_PRELOAD=target/release/libequicord.so discord-phoenix` or
   `target/release/equicord-inject target/release/libequicord.so /path/to/discord-phoenix`).
   Enable the plugin in Equicord settings; the log is
   `~/.local/share/equicord/equicord.log`.

Use a Phoenix build the Equicord-2 locators know: the pinned canary
`2.0.101700` (ELF build-id `2180a002f939fee877cd86b89ceb35515a019651`). Other
builds can fail to locate the settings tab or profile hooks and then show no
image nodes or sections.

Tested on Linux with Equicord-2 `da66399` + this patch and Phoenix 2.0.101700:
the plugin loads, records avatars from gateway `READY`/events, re-runs gap fill
and recent pull after `READY`, validates CDN avatars with native `fetch` HEAD
(200 for live, 404 for missing) and degrades cleanly when authenticated
`RestAPI` is unavailable.

## What this port does

- Tracks your own avatar, explicitly tracked users and optionally all friends.
- Captures avatar changes from gateway events: `READY`, `USER_UPDATE`,
  `GUILD_MEMBER_UPDATE`, `GUILD_MEMBERS_CHUNK`, `MESSAGE_CREATE`,
  `PRESENCE_UPDATE`.
- Stores metadata in `@api/DataStore` under the same keys as the web plugin
  (`vc-avh-history`, `vc-avh-tracked`, history version 2).
- Probes avatars on the CDN with `fetch` HEAD requests when the host supports
  it (Linux x86-64 through the patch's native Rust libcurl tunnel), validates
  the hash and records the format that actually exists; falls back to
  optimistic recording with one clear log line when `fetch` is unavailable.
- Polls tracked users through `RestAPI` and syncs your archived avatars from
  `/users/@me/avatars` when the host exposes REST. Equicord-2 on Linux has no
  authenticated `RestAPI` yet, so those paths stop after one clear log line;
  gateway, store capture and CDN probing keep working.
- Re-runs the startup gap fill and recent-avatar pull when gateway `READY`
  arrives, because the plugin starts before Phoenix has its current user or
  cached friends.
- Profile section with a 4-thumbnail clickable preview, change count, last
  change date, header shortcut and Browse history / Copy current URL buttons.
- History modal (lightbox) with large preview, format/archive badges, date and
  hash metadata, Previous/Next, Copy URL, Open, Download, inline-confirm Delete
  and a horizontal scrollable thumbnail rail with active highlight.
- Context menu rows for viewing history, remembering the current avatar,
  tracking/untracking a user, syncing recent avatars and resetting all history
  (where the host exposes user context menus).
- JSON export/import in the same `version: 1` shape as the web plugin
  (metadata only; blobs are exported empty and ignored on import).

## Known host limits

- Equicord-2 on Linux has no authenticated `RestAPI`, so background API
  re-checks and `/users/@me/avatars` sync are disabled there. CDN probing works
  on Linux x86-64 through the patch's native Rust fetch tunnel.
- No local image blobs or `Set avatar` yet: Equicord-2 has no DOM/canvas and
  no blob URLs; images are loaded from Discord CDN URLs by Phoenix.
- The plugin is metadata-only in the LevelDB-free JSON DataStore; no cloud
  sync.
- A few UI hooks (clickable profile previews and the horizontal rail) need the
  host patch above until Equicord-2 grows those node features itself.
