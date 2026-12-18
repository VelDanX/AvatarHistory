# AvatarHistory for Discord Phoenix (Sunbird)

`avatarHistory.js` is a standalone [Sunbird](https://sunbird.tools/) JavaScript
plugin that brings the core of AvatarHistory to Discord Phoenix (the native
Rust client). It uses the typed `phoenix` API documented in Sunbird's
`crates/runtime/phoenix.d.ts` and does not depend on Vencord/Equicord, React,
the DOM, or IndexedDB.

## Install

1. Open **Settings → Sunbird → Plugins**.
2. Press **+ File** and pick `phoenix/avatarHistory.js` (or copy it into
   `<discord-phoenix-data>/sunbird/plugins/avatarHistory.js` and restart).
3. Keep the plugin enabled. Its settings appear on the plugin's page.

Permissions requested in the header: `gateway` (gateway events) and
`discord-read` (read-only user/relationship/recent-avatar requests). Avatar
images are loaded from `cdn.discordapp.com`, which Sunbird allows without the
`http` permission.

## Compatibility

The port is written against Sunbird's documented `phoenix` API and guards
optional pieces used on newer builds: `phoenix.here()` falls back to
`phoenix.discord.me()` / `GET /users/@me`; optional gateway events
(`guildMemberUpdate`, `guildMembersChunk`, `presenceUpdate`) are only hooked
when the running build exposes them; `addProfileTab`, `addMenuAction`,
`addUserPanel`, `choose`, `copy` and `onUnload` are feature-detected. Older
builds without `ui.addUserPanel` still get the profile tab/page viewer and
rail; without `ui.choose` destructive confirmations cancel instead of
throwing. The plugin needs the core JS API: `gateway` events, `discord` GET,
`storage`, `settings`, `ui`, `on`, `platform` and `sleep`.

API-session readiness is handled on startup: `phoenix.discord.me()` may answer
from cache before Phoenix has made its first HTTP request, so bootstrap waits
for a real `GET /users/@me` before pulling recents or sweeping, and a delayed
session is downgraded to a debug retry instead of a warning.

## What works in this port

- Passive recording from gateway events (`userUpdate`, `messageCreate`; plus
  `guildMemberUpdate` / presence events where the Phoenix build exposes them).
- Background re-check of tracked users and friends via `phoenix.discord.get`
  with a configurable interval (30–1800 s) and a chunked `phoenix.sleep` loop
  (QuickJS has no `setTimeout`).
- Manual tracking, "Remember current avatar", recent-avatar sync
  (`/users/@me/avatars`), reset-all, and profile history UI via
  `phoenix.ui.addProfileTab` (a native profile tab on phones, a message-menu
  page for the author on Desktop Phoenix) + `phoenix.ui.addMenuAction`.
- **Lightbox + rail**: the profile history tab has an "Open lightbox" viewer
  (selected record shown large with Previous/Next/Copy/Delete/Close actions)
  and a clickable rail of thumbnail entries below it. On Desktop Phoenix the
  same viewer is also mirrored into `phoenix.ui.addUserPanel` (image, progress
  `1/N`, Previous/Next/Copy/Close buttons) because Desktop's page/profile
  renderer draws only text and buttons; on mobile `ProfileBlock` renders the
  actual avatar/image thumbnails. A "Open my avatar lightbox" settings button
  opens your own viewer directly.
- Same storage/export record shape as the Equicord plugin (`version: 1`,
  `users: { [userId]: { records, lastSeenAt } }`, `tracked` user IDs).
  **Copy all history (JSON)** writes an Equicord-compatible export to the
  clipboard; **Import history JSON** accepts the same `users` map (embedded
  blobs are ignored in this port).
- History is coalesced into `phoenix.storage` (`state` key) and flushed on
  unload.

## Differences from the Equicord plugin

Sunbird's JavaScript API does not expose binary response bodies or a writable
filesystem, so this port deliberately does **not**:

- download local blob copies of avatars (history entries keep Discord CDN
  links, including `archived/<avatarId>` links when known);
- set an avatar on your profile (`PATCH /users/@me` needs a base64 image data
  URL);
- observe DOM/resource-timing requests (there is no DOM/Performance API in
  QuickJS); it relies on gateway + REST instead;
- render a fullscreen overlay on Desktop Phoenix: Sunbird's desktop
  `PageSection`/`ProfileBlock` renderer has no image section, so desktop uses
  the `addUserPanel` image/progress viewer and text/button lists, while mobile
  renders the profile tab's avatar/image blocks directly.

When Sunbird gains binary fetch/filesystem support, these can be added without
changing the stored history format.

## Porting boundary in the Equicord plugin

The pure, host-independent parts of the TS plugin are reusable for future
Sunbird/Rust ports:

- `src/cdnUrl.ts` — CDN URL building and format fallbacks.
- `src/config.ts`, `src/poll.ts` — limits and interval math.
- `src/store/types.ts`, `src/store/transfer.ts` — record shape, hash equality,
  export/import validation.
- `src/sync/ownRequests.ts` — request ledger (clock uses `compat.ts`).

Host-bound modules (Equicord only for now): `@webpack/common` (Flux, REST,
UserStore, modals/menus, React), `@api/DataStore`, `@api/Settings`,
`@api/ProfileSections`, and `src/sync/sniffer.ts`/UI components (DOM).
`src/compat.ts` contains the feature-detection used by the DOM sniffer and
timers; it degrades gracefully when `document`/`MutationObserver`/
`performance` are absent.
