# AvatarHistory for Equicord-2 (Discord Phoenix)

TypeScript plugin port of the web plugin for
[Equicord-2](https://github.com/Equicord/Equicord-2) (`dev` branch).

## Build and load

Apply `patches/equicord2-ui-hooks.patch` to the Equicord-2 checkout (it adds
clickable `image` nodes and action handlers to profile sections, profile
sections in the full profile modal, plus horizontal scroll support for
lightbox rails), copy `avatarHistory/` into the checkout as
`plugins/avatarHistory/`, then:

```sh
pnpm --dir plugins run check
pnpm --dir plugins run bundle
cp dist/plugins/avatarHistory.js ~/.local/share/equicord/plugins/
```

Run Phoenix with the Equicord-2 loader (dev build reads the `plugins/` folder;
on Linux `LD_PRELOAD=/path/to/libequicord.so discord-phoenix` or
`target/release/equicord-inject /path/to/discord-phoenix`). Enable the plugin in
Equicord settings; the log is `~/.local/share/equicord/equicord.log`.

Use a Phoenix build the Equicord-2 locators know (for example the pinned canary
`2.0.101700`, ELF build-id `2180a002f939fee877cd86b89ceb35515a019651`). Older
builds such as `2.0.101321` fail `settings: settings section window and context
missing` and `settings: images off`, so the Equicord settings tab and image
nodes do not appear there.

## What this port does

- Tracks your own avatar, explicit tracked users and optionally all friends.
- Captures avatar changes from gateway events: `READY`, `USER_UPDATE`,
  `GUILD_MEMBER_UPDATE`, `GUILD_MEMBERS_CHUNK`, `MESSAGE_CREATE`,
  `PRESENCE_UPDATE`.
- Stores metadata in `@api/DataStore` under the same keys as the web plugin
  (`vc-avh-history`, `vc-avh-tracked`, history version 2).
- Polls tracked users via `RestAPI` when the host supports it, and syncs your
  archived avatars from `/users/@me/avatars` when REST is available. On hosts
  without REST (currently Equicord-2 on Linux) the plugin skips these paths
  after one clear log line and keeps gateway/store capture working.
- Profile section with a 4-thumbnail clickable preview, change count, last
  change date, header shortcut and Browse history / Copy current URL buttons.
- History modal (lightbox) with large preview, format/archive badges, date and
  hash metadata, Previous/Next, Copy URL, Open, Download, inline-confirm Delete
  and a horizontal scrollable thumbnail rail with active highlight.
- Context menu rows for remembering the current avatar, tracking/untracking a
  user, syncing recent avatars and resetting all history (where the host
  exposes user context menus).
- JSON export/import in the same `version: 1` shape as the web plugin
  (metadata only; blobs are exported empty and ignored on import).

## Known host limits

- Equicord-2 on Linux currently has no `RestAPI`/`fetch`, so CDN probing,
  background API re-checks and archived-avatar sync are disabled there; new
  hashes are recorded optimistically from gateway/store data.
- No local image blobs or `Set avatar` yet: Equicord-2 has no DOM/canvas and
  no blob URLs; images are loaded from Discord CDN URLs by Phoenix.
- The plugin is metadata-only in LevelDB-free JSON DataStore; no cloud sync.
