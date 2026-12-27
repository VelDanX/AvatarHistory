# AvatarHistory for Equicord-2 (Discord Phoenix)

AvatarHistory plugin for [Equicord-2](https://github.com/Equicord/Equicord-2), the
native Equicord client for Discord Phoenix (`dev` branch). The UI is built from
declarative `UiNode` trees rendered by Equicord-2's GPUI host, and the plugin
uses the `equicord` bridge for storage, images, REST and gateway events.

> **Client-side only.** Everything runs inside your running Discord Phoenix
> client — there is no server component, no bot and no external service. While
> the client is closed or offline, the plugin does not run at all: no events, no
> sweeps, nothing recorded.
>
> What that costs you: after time away, **your own** history is restored in full
> (Discord keeps your old avatars server-side), and for **other users** only the
> avatar that is current *now* is discovered — intermediate changes are gone for
> good, because Discord exposes no avatar history for anyone but yourself. On
> the next launch the background sweep starts with whoever has gone longest
> unconfirmed, so the users most likely to have changed are checked first.

[![Equicord-2](https://img.shields.io/badge/Equicord--2-Phoenix-768AD4)](https://github.com/Equicord/Equicord-2) [![TypeScript](https://img.shields.io/badge/TypeScript-6.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org) [![License](https://img.shields.io/badge/license-GPL--3.0--or--later-blue?logo=gnu&logoColor=white)](LICENSE) [![GitHub](https://img.shields.io/badge/repo-GitHub-181717?logo=github&logoColor=white)](https://github.com/VelDanX/AvatarHistory) [![Codeberg](https://img.shields.io/badge/mirror-Codeberg-2185D0?logo=codeberg&logoColor=white)](https://codeberg.org/VelDanX/AvatarHistory)

**English** · [Русский](#русский)

## Features

- Tracks your own avatar changes (toggle in settings)
- Track any user via right-click → "Track avatar changes"
- Optionally auto-track all your friends (toggle in settings)
- Background tracking: avatars of tracked users are re-checked periodically
- Settings show a live overview of tracked users (count + list, badges for `you`/`friend`/`manual`, copyable IDs, untrack buttons)
- Polite to the API: background checks are paced, capped per interval and back off automatically on rate limits
- Instant capture: avatar changes seen in the client's gateway stream (messages, presence, member updates) and on opened profiles are recorded as they arrive; there is no DOM resource-timing sniffer in Phoenix
- Guild member data is a source too: a tracked user's new avatar is recorded from member updates and chunks, even before it is rendered — no extra API calls
- Syncs the whole list of your own previous avatars that Discord keeps server-side (`/users/@me/avatars`) — at startup or on demand from the context menu
- Profile section with a 4-avatar preview in one row; click opens the fullscreen viewer on that very avatar
- Fullscreen lightbox: navigate with arrows or the thumbnail rail, download, copy URL, delete, "remember current avatar", and set one of your saved avatars (or a locally picked image) as your profile picture with a movable/resizable crop square; animated avatars need Nitro
- Info pill shows the record date/time with UTC offset, dimensions, image format and file/payload size, plus the live zoom percentage
- Local copies on disk (`equicord.blobs`, ≤ 10 MB each, within a configurable total cache budget) are saved when an avatar is seen and stay viewable offline or after the CDN drops it; older records without a copy are repaired when opened. Settings display current storage usage and stop adding new copies once the budget is reached; history records themselves are never removed by it
- Export / import history as a zip archive from the settings tab (records manifest + stored image files; Rust builds and unpacks it natively, so large archives never pass through JS)
- Auto-purge of your own records that no longer resolve on the CDN (at startup and on manual sync)
- Dedicated **AvatarHistory** settings tab with the paged gallery, storage bar, tracked users overview, export/import and plugin settings; can be hidden with the `hideSettingsTab` setting (default off) while keeping all settings accessible from the plugin card in Plugins

## Preview

The screenshots below show the unified AvatarHistory interface (the same layout is used in Equicord / Electron and Equicord-2 / Phoenix).

**Right-click a user** — the plugin adds "Remember current avatar" and "Track avatar changes":

![Context menu](docs/screenshots/context-menu.png)

**Profile section** — the profile shows an "Avatar history" section and a one-row preview of the last 4 avatars; each thumbnail opens the gallery on that avatar, and the header opens the current one and carries the change counter:

![Profile section](docs/screenshots/profile-section.png)

**Lightbox** — fullscreen viewer over the whole history: large square preview, "1 of N" counter, record timestamp (UTC plus local offset), dimensions, format, payload size and live zoom percentage in the info pill, action bar below (set as avatar, download, copy URL, delete, More), and a horizontally scrollable thumbnail rail with the active avatar centered:

![Lightbox](docs/screenshots/lightbox.png)

**Image menu** — right-click the avatar inside the viewer for "Set as avatar", "Choose image from computer…", "Download", "Copy URL" and "Delete":

![Image menu](docs/screenshots/image-menu.png)

**Setting a saved avatar** — from the Lightbox, pick "Set this avatar" or "Choose image from computer…" from the Set avatar menu. The crop square moves by dragging and resizes from any of its four corners; Cancel/Set avatar buttons sit in the same toolbar, and the upload progress bar appears while setting:

![Setting Avatar — confirm applying a stored avatar](docs/screenshots/set-avatar.jpg)
![Setting avatar — the upload runs in place](docs/screenshots/set-avatar-progress.jpg)
![Avatar updated — the green confirmation toast](docs/screenshots/avatar-updated.jpg)

**Zoom** — the fullscreen viewer magnifies an avatar inside its frame with the mouse wheel or a double-click, and shows the current percentage in the info pill while zoomed:

[![Set an avatar and zoom — scroll or double-click to magnify (video)](docs/screenshots/set-avatar-zoom.jpg)](docs/screenshots/set-avatar-zoom.mp4)


## Settings

The dedicated **AvatarHistory** tab (settings sidebar → AvatarHistory) contains the gallery, storage overview, tracked users list, export/import and the plugin settings below. All plugin settings are also available from the plugin card in Plugins.

| Setting | Default | Description |
| ------- | ------- | ----------- |
| `hideSettingsTab` | ✘ | Hide the separate AvatarHistory tab in settings. All settings stay reachable from the plugin card in Plugins |
| `downloadResolution` | All | Resolution used when downloading avatars (lightbox and gallery): All (original), 1024×1024, 512×512, 256×256, 128×128 or 64×64. Fixed sizes downscale the local copy when available and otherwise request the matching Discord CDN size |
| `cacheBudgetMegabytes` | 512 | Total storage budget for local avatar copies, in MB (32–4096). When reached, new copies are skipped; existing copies and all history records stay |
| `downloadConcurrency` | 3 | Maximum simultaneous avatar image downloads (1–8). Lower is gentler on network/CPU; higher fills a large history faster |
| `objectUrlCacheLimit` | 64 | How many recently viewed avatar image data URLs stay cached in memory (8–512). Keeps Set avatar/export fast without re-reading disk |
| `trackSelf` | ✔ | Track your own avatar changes |
| `trackFriends` | ✘ | Auto-track avatar changes of all your friends |
| `pollTracked` | ✔ | Periodically re-check tracked users' avatars in the background. If disabled, avatars of other tracked users only update when you view their profile |
| `gatewaySync` | ✔ | Also read avatars off Discord's gateway stream (`USER_UPDATE`, `GUILD_MEMBER_UPDATE`, `MESSAGE_CREATE`, `PRESENCE_UPDATES`): changes of tracked users are caught in the background, even for profiles you never open and messages you never scroll to. With this on, the Auto poll interval becomes a floor of 5 minutes — the sweep is a safety net for what events miss, not the primary source. With it off, none of these four events are read: the sweep, avatars the client renders, and your own avatar changes (`trackSelf`) are what remains |
| `pollIntervalMode` | Auto | Interval mode: **Auto** tunes the re-check interval to the number of tracked users (30 s – 30 min, or 5 min – 30 min with `gatewaySync` on); **Manual** shows a seconds input pre-filled with the interval Auto currently picks |
| `pollIntervalSeconds` | 30 s (Manual only) | Fixed re-check interval in seconds (30–1800) — only shown when the mode is set to Manual. Auto never overwrites it |

![Settings](docs/screenshots/settings.png)

## Install

This is the Equicord-2 (`dev` branch) plugin, not the Equicord/Electron `userplugins` build.

1. Apply `patches/equicord2-ui-hooks.patch` to your Equicord-2 checkout from its root:

   ```sh
   git apply /path/to/avatarHistory-equicord2/patches/equicord2-ui-hooks.patch
   ```

   The patch is a diff against Equicord-2 `dev` commit `6fe0fec` (the snapshot
   this plugin is built and tested against). It is a **host-side** patch for
   `crates/equicord-loader` — see "What the patch is" below. Upstream Equicord-2
   moves fast, so if your checkout is newer than `6fe0fec` and the patch does not
   apply cleanly, run `git apply --3way` or rebase the small diff.
2. Copy this plugin directory into the Equicord-2 checkout as
   `plugins/avatarHistory/` (or clone directly to that path), then build and
   install:

   ```sh
   pnpm --dir plugins run check
   pnpm --dir plugins run bundle
   cargo build --release -p equicord-loader
   cp dist/plugins/avatarHistory.js ~/.local/share/equicord/plugins/
   cp target/release/libequicord.so ~/.local/lib/equicord2/libequicord.so
   ```

   A release build embeds `dist/plugins/avatarHistory.js` into
   `libequicord.so`, so re-run `cargo build --release -p equicord-loader` after
   every plugin bundle. On Linux the loader links `libcurl`, so building
   Equicord-2 needs the `libcurl4-openssl-dev` / `libcurl.so` development package.
3. Run Discord Phoenix with the Equicord-2 loader installed, enable the plugin
   in Equicord settings. The loader log is
   `~/.local/share/equicord/equicord.log`.

Use a Phoenix build the Equicord-2 locators support; other builds can fail to
locate the settings/profile hooks and then show no plugin sections or nodes.

### What the patch is

Equicord-2 runs plugin JavaScript in a QuickJS bridge: plugins describe their
interface as JSON `UiNode` trees, and the Rust loader converts those trees into
native Phoenix GPUI views. At the tested `dev` snapshot, the loader did not yet
expose everything this plugin needs, so `patches/equicord2-ui-hooks.patch`
adds those host capabilities to `crates/equicord-loader`:

- **Full-window overlay modals** (`overlay: true`) rendered without the native
  modal frame, with viewport-relative `vw`/`vh`/`calc(...)` lengths,
  `fitSquare` sizing, absolute/percentage layout, border widths, opacity,
  tooltipped icon buttons and clickable image nodes;
- **Input routing** for scroll-wheel zoom, horizontal crop/drag panning and
  Linux x86-64 Escape/arrow keys to the open overlay modal (including swallowing
  held-Escape repeats so closing the lightbox never cascades into modals beneath);
- **Runtime settings-tab visibility** (`equicord.setSettingsTabVisible` and
  `settingsTab.visible`) plus `equicord.ui.redraw()` so settings components
  refresh after async actions;
- **Per-plugin binary blob storage** (`equicord.blobs`) served to GPUI as
  `equicord/avatars/...` runtime assets, initial horizontal scroll offsets for
  centered rails, and right-click node actions;
- **Profile/settings UI hooks**: clickable nodes and actions in profile
  sections, profile sections in the full profile modal, and
  `image`/`scroll`/`badge`/`avatar`/`dot`/row/hover/action nodes in COMPONENT
  settings trees;
- **Unauthenticated `fetch` tunnel** on Linux x86-64 (libcurl) so CDN probing
  and same-image comparison work there too.

The patch does not modify Discord Phoenix itself, only Equicord-2's loader.
Plugin code and the patch must be kept in sync — regenerate the patch from
your host diff whenever you change the loader hooks.

## Mirrors

- GitHub: <https://github.com/VelDanX/AvatarHistory>
- Codeberg: <https://codeberg.org/VelDanX/AvatarHistory>

## Data storage

All data stays local. History metadata is stored through Equicord-2's DataStore
with the same keys as the classic plugin, and local image copies are plain
files under `~/.local/share/equicord/plugins-data/avatars/<owner>/` served
through `equicord.blobs`. Nothing is synced to the cloud.

| Key | Content |
| --- | ------- |
| `vc-avh-history` | Per-user entry: the avatar records (hash, timestamp, format, dimensions, payload byte size) plus `lastSeenAt` — when this user's current avatar was last confirmed. That watermark orders the background sweep |
| `vc-avh-tracked` | Manually tracked user IDs |

Older stores are migrated on first start (the flat record map and the
intermediate `{version, users}` shape are both accepted), then rewritten once
in the current format.

Archive import accepts only image files with PNG/GIF/WebP headers, ignores
unknown fields, future timestamps and unsafe avatar IDs. Limits: 1 GB archive,
100,000 records and 10,000 users; arbitrary URLs are never fetched.

## Equicord-2 host notes

- Local copies are plain files served through the artwork/asset hook; the
  `objectUrlCacheLimit` setting bounds how many decoded local copies stay cached
  as in-memory data URLs for quick Set avatar/export.
- WebP data URLs are not converted to PNG for Set avatar; GIF frames are kept
  when applying an animated avatar.
- The lightbox supports wheel/double-click zoom and drag panning; backdrop
  blur, rail edge fades and hover/zoom transitions are still host-limited. Set
  avatar and More/image menus open inline panels.
- Lightbox keyboard shortcuts rely on the host patch's Linux overlay key route;
  on other hosts they need the `equicord:keydown` event.
- Multi-account Phoenix: the loader currently exposes one global `currentUser`
  (`state.me`, overwritten by the last account's `READY`). `trackSelf`, the
  lightbox's "Set as avatar" and profile self-checks can therefore target a
  background account instead of the active window until the loader exposes
  active-account scoping.

## Checks

- `pnpm --dir plugins run check` and `pnpm --dir plugins run bundle` in the
  Equicord-2 checkout.
- `git apply --check patches/equicord2-ui-hooks.patch` against the matching
  Equicord-2 host snapshot.
- Live Phoenix verification covers the overlay lightbox layout, profile preview,
  wheel and double-click zoom, crop square, menu/navigation actions, confirm
  bars, Escape handling and the settings gallery/tracked users/transfer
  components.

## License

GPL-3.0-or-later — see `LICENSE`.

## Project structure

```
avatarHistory/
├── index.ts                        # Entry point: definePlugin, settings tab, gateway, profile section, context menus
├── patches/
│   └── equicord2-ui-hooks.patch    # Host-side overlay modal / UI / blob / settings hooks for Equicord-2
├── docs/screenshots/               # Screenshots for the README
│
├── src/
│   ├── config.ts                   # Constants: copy budget, CDN timeout, intervals
│   ├── services.ts                 # Start/stop of store loading and background machinery
│   ├── tracking.ts                 # "Should we track this user" and avatar recording
│   ├── poll.ts                     # Sweep targets + Auto interval math (pure: no settings writes)
│   ├── contextMenu.ts              # Menu items: remember avatar, track, sync, reset history
│   ├── settings.ts                 # definePluginSettings + interval-setting migration
│   ├── cdnUrl.ts                   # CDN avatar URL builder (regular and archived)
│   │
│   ├── store/                      # Data; import only from store/index
│   │   ├── index.ts                # Barrel: re-exports storage, single import point for plugins
│   │   ├── types.ts                # Data keys and types (AvatarRecord, UserHistory, sameHash)
│   │   ├── history.ts              # History + lastSeenAt, migration, tracked users, subscriptions
│   │   ├── blobs.ts                # Local copies via equicord.blobs, budgets, data URLs, paths
│   │   └── transfer.ts             # History export / import archive (zip)
│   │
│   ├── sync/                       # Syncing with Discord and the CDN
│   │   ├── bgSync.ts               # Background re-check: intervals, stagger, 429 backoff
│   │   ├── gateway.ts              # Avatars off Discord's gateway stream
│   │   └── image.ts                # Fetch bytes, image dimension parsing and data URLs
│   │
│   └── ui/                         # Declarative interface (Equicord.UiNode)
│       ├── index.ts                # UI barrel
│       ├── common.ts               # Shared formatting, toast/redraw, image source helpers
│       ├── avatarPlaceholder.ts    # Dated "Invalid image" placeholder tiles/stages
│       ├── ProfileSection.ts       # Profile preview section and click handling
│       ├── TrackedUsersOverview.ts # Live list of tracked users in settings
│       ├── HistoryTransfer.ts      # Export / import of the whole history
│       ├── galleryStore.ts         # Gallery entries, selection and paging state
│       ├── AvatarGallery.ts        # Selectable gallery, storage bar and gallery window
│       ├── SettingsPage.ts         # Dedicated AvatarHistory settings tab
│       └── lightbox/
│           ├── Lightbox.ts         # Full-window viewer, rail, crop overlay, overlay key route
│           └── actions.ts          # Download, copy URL, crop-and-set avatar helpers
│
└── LICENSE
```

Data flow: `index.ts` → `services.ts` starts `sync/` and `tracking.ts`; those
write into `store/`, and `ui/` reads from there through `store/index.ts`
(`getHistory`, `subscribeHistory`, `useTrackedUsers`-style helpers). Direct
imports from individual `store/` files elsewhere are forbidden — that way a
storage refactor cannot break the rest of the plugin.

---

## Русский

<a name="русский"></a>
Плагин для Equicord-2 (нативного клиента Equicord для Discord Phoenix, ветка
`dev`): пассивно записывает смены аватаров и показывает историю прямо в
профиле пользователя.

> **Только на стороне клиента.** Всё работает внутри запущенного клиента
> Discord Phoenix — серверной части, бота и внешних сервисов нет. Пока клиент
> закрыт или не в сети, плагин не работает вообще: ни событий, ни фоновых
> проверок, ничего не записывается.
>
> Чем это приходится платить: после отсутствия **своя** история восстанавливается
> полностью (Discord хранит ваши старые аватары на своей стороне), а по **другим
> юзерам** обнаруживается только тот аватар, который актуален *сейчас*, —
> промежуточные смены теряются навсегда, потому что Discord не отдаёт историю
> аватаров никому, кроме вас. При следующем запуске фоновая проверка начинает
> с тех, кого дольше всего не перепроверяли, так что в первую очередь
> проверяются те, кто вероятнее всего изменился.

## Возможности

- Автоотслеживание смены своего аватара (тогл в настройках)
- Отслеживание любого пользователя через ПКМ → «Track avatar changes»
- Опциональное автоотслеживание всех друзей (тогл «Track friends»)
- Фоновое отслеживание: аватарки отслеживаемых юзеров периодически перепроверяются
- В настройках — живой обзор отслеживаемых (количество + список, бейджи
  «вы»/«друг»/«вручную», копируемые UserID, кнопки удаления)
- Бережно к API: фоновые проверки идут с паузами, ограничены за интервал и сами
  отступают при рейт-лимитах
- Мгновенный захват: смены аватара из гейтвей-потока клиента (сообщения,
  присутствие, обновления участников) и при открытии профиля записываются сразу;
  DOM-снайфера resource timing в Phoenix нет
- Данные участников сервера — тоже источник: новый аватар отслеживаемого
  юзера фиксируется из обновлений участников и чанков, ещё до отрисовки —
  без дополнительных запросов к API
- Синхронизация всего списка своих прошлых аватаров, которые хранит сервер
  Discord (`/users/@me/avatars`) — при старте или по запросу из контекстного меню
- Секция в профиле с превью 4 аватаров в один ряд; клик открывает полноэкранный
  просмотр на конкретном аватаре
- Полноэкранный лайтбокс: навигация стрелками и лентой миниатюр, скачивание,
  копия URL, удаление, «запомнить текущий аватар» и установка сохранённого
  аватара (или локального файла) с квадратом кропа; для анимированных нужен Nitro
- Инфо-пилла показывает дату и время записи (UTC + локальный часовой пояс),
  размеры, формат и вес картинки, а также текущий процент зума
- Локальные копии на диске (`equicord.blobs`, ≤ 10 МБ каждая, в пределах
  настраиваемого общего бюджета кэша) сохраняются в момент, когда аватар увиден,
  и остаются доступными без сети даже после удаления аватара с CDN; старые
  записи без копии докачиваются при открытии. Блок настроек показывает
  текущее использование хранилища и перестаёт добавлять новые копии при
  достижении бюджета; сами записи истории при этом не удаляются
- Экспорт / импорт истории zip-архивом из вкладки настроек (манифест записей + файлы картинок; Rust собирает и распаковывает архив нативно, поэтому большие архивы не проходят через JS)
- Автоочистка собственных записей, которых больше нет на CDN (при старте и при
  ручном синке)
- Отдельная вкладка **AvatarHistory** в настройках с галереей, индикатором
  хранилища, списком отслеживаемых, экспортом/импортом и настройками плагина;
  вкладку можно скрыть настройкой `hideSettingsTab` (по умолчанию выключено),
  все настройки остаются доступными в карточке плагина в Plugins

## Превью

Скриншоты ниже показывают единый интерфейс AvatarHistory (одинаковая раскладка
в Equicord / Electron и Equicord-2 / Phoenix).

**Клик правой кнопкой по пользователю** — плагин добавляет пункты «Remember
current avatar» и «Track avatar changes»:

![Контекстное меню](docs/screenshots/context-menu.png)

**Секция в профиле** — в профиле отображается секция «Avatar history» и превью
последних 4 аватаров в один ряд; кликабельна каждая миниатюра, шапка открывает
текущий аватар и несёт счётчик изменений:

![Секция в профиле](docs/screenshots/profile-section.png)

**Лайтбокс** — полноэкранный просмотр всей истории: крупный квадратный аватар,
счётчик «1 of N», дата записи (UTC + локальный часовой пояс), размеры, формат,
вес картинки и текущий процент зума в инфо-пилле, панель действий снизу
(поставить как аватар, скачать, копия URL, удаление, «More») и горизонтальная
лента всех сохранённых аватаров с активным по центру:

![Лайтбокс](docs/screenshots/lightbox.png)

**Меню картинки** — ПКМ по аватару внутри просмотрщика: «Set as avatar»,
«Choose image from computer…», «Download», «Copy URL», «Delete»:

![Меню картинки](docs/screenshots/image-menu.png)

**Установка сохранённого аватара** — в лайтбоксе выберите «Set this avatar» или
«Choose image from computer…» в меню Set avatar. Квадрат кропа двигается
перетаскиванием и меняет размер за любой из четырёх углов; кнопки Cancel /
Set avatar находятся в той же панели, а во время загрузки появляется индикатор
прогресса:

![Установка аватара — подтверждение применения сохранённого аватара](docs/screenshots/set-avatar.jpg)
![Установка аватара — загрузка идёт на месте](docs/screenshots/set-avatar-progress.jpg)
![Avatar updated — зелёное уведомление о подтверждении](docs/screenshots/avatar-updated.jpg)

**Зум** — полноэкранный просмотрщик увеличивает аватар внутри рамки колесом
мыши или двойным кликом, а в инфо-пилле сверху виден текущий процент:

[![Установка аватара и зум — скролл или двойной клик для увеличения (видео)](docs/screenshots/set-avatar-zoom.jpg)](docs/screenshots/set-avatar-zoom.mp4)


## Настройки

Отдельная вкладка **AvatarHistory** (сайдбар настроек → AvatarHistory) содержит
галерею, обзор хранилища, список отслеживаемых, экспорт/импорт и настройки
плагина. Все настройки плагина также доступны в карточке плагина в Plugins.

| Настройка | По умолчанию | Описание |
| --------- | ------------ | -------- |
| `hideSettingsTab` | ✘ | Скрыть отдельную вкладку AvatarHistory в настройках. Все настройки остаются в карточке плагина в Plugins |
| `downloadResolution` | All | Разрешение при сохранении аватаров (лайтбокс и галерея): All (оригинал), 1024×1024, 512×512, 256×256, 128×128 или 64×64. Фиксированный размер уменьшает локальную копию, если она есть, иначе запрашивает соответствующий размер у CDN Discord |
| `cacheBudgetMegabytes` | 512 | Общий бюджет хранения локальных копий аватаров, МБ (32–4096). При достижении новые копии не сохраняются; существующие копии и все записи истории остаются |
| `downloadConcurrency` | 3 | Максимум одновременных загрузок изображений аватаров (1–8). Меньше — бережнее к сети и CPU; больше — быстрее наполняет большую историю |
| `objectUrlCacheLimit` | 64 | Сколько недавно просмотренных data URL аватаров остаются в памяти (8–512). Ускоряет Set avatar и экспорт без повторного чтения диска |
| `trackSelf` | ✔ | Отслеживать свой аватар |
| `trackFriends` | ✘ | Автоотслеживание аватаров всех друзей |
| `pollTracked` | ✔ | Периодически перепроверять аватарки отслеживаемых в фоне. Если выключено — аватарки других отслеживаемых обновляются только при просмотре их профиля |
| `gatewaySync` | ✔ | Дополнительно читать аватарки из гейтвей-потока Discord (`USER_UPDATE`, `GUILD_MEMBER_UPDATE`, `MESSAGE_CREATE`, `PRESENCE_UPDATES`): смены аватарок отслеживаемых ловятся в фоне, даже для профилей, которые вы не открывали, и сообщений, до которых не прокручивали. С включённой настройкой автоинтервал получает флор в 5 минут — свип становится страховкой на то, что события пропустили, а не основным источником. При выключении эти события не читаются вообще — остаются свип, аватарки, которые клиент отрисовал, и смены своего аватара (`trackSelf`) |
| `pollIntervalMode` | Auto | Режим интервала: **Auto** подстраивает интервал перепроверки под число отслеживаемых (30 с – 30 мин, а с `gatewaySync` — 5 мин – 30 мин); **Manual** показывает поле ввода секунд, подставленное с тем интервалом, который Auto выбирает сейчас |
| `pollIntervalSeconds` | 30 с (только Manual) | Фиксированный интервал перепроверки в секундах (30–1800) — показывается только в режиме Manual. Auto его не перезаписывает, это ваше значение |

![Настройки](docs/screenshots/settings.png)

## Установка

Это плагин для Equicord-2 (`dev`), а не сборка `src/userplugins` для Equicord / Electron.

1. Примените `patches/equicord2-ui-hooks.patch` в корне чекаута Equicord-2:

   ```sh
   git apply /path/to/avatarHistory-equicord2/patches/equicord2-ui-hooks.patch
   ```

   Патч сделан против Equicord-2 `dev` коммита `6fe0fec` (снимок, на котором
   плагин собран и проверен). Это **патч хоста** для `crates/equicord-loader` —
   подробнее ниже. Upstream `dev` быстро меняется, поэтому если ваш чекаут новее `6fe0fec` и
   патч не применяется чисто, используйте `git apply --3way` или перебазируйте
   небольшой diff.
2. Скопируйте эту папку плагина в чекаут Equicord-2 как
   `plugins/avatarHistory/`, затем соберите и установите:

   ```sh
   pnpm --dir plugins run check
   pnpm --dir plugins run bundle
   cargo build --release -p equicord-loader
   cp dist/plugins/avatarHistory.js ~/.local/share/equicord/plugins/
   cp target/release/libequicord.so ~/.local/lib/equicord2/libequicord.so
   ```

   Release-сборка встраивает `dist/plugins/avatarHistory.js` в
   `libequicord.so`, поэтому после каждого бандла плагина нужно повторно
   запускать `cargo build --release -p equicord-loader`. На Linux загрузчик
   линкуется с `libcurl`, так что для сборки нужен пакет разработки
   `libcurl4-openssl-dev` / `libcurl.so`.
3. Запустите Discord Phoenix с установленным загрузчиком Equicord-2 и включите
   плагин в настройках Equicord. Лог загрузчика:
   `~/.local/share/equicord/equicord.log`.

Используйте сборку Phoenix, которую поддерживают локаторы Equicord-2; на
других сборках хуки настроек/профиля могут не найтись, и секции плагина не
появятся.

### Что это за патч

Equicord-2 запускает JS плагинов в QuickJS: плагин описывает интерфейс JSON-деревом
`UiNode`, а Rust-загрузчик превращает его в нативные GPUI-вью Phoenix. На
проверенном снимке `dev` в загрузчике ещё не было некоторых возможностей,
которые нужны плагину, поэтому `patches/equicord2-ui-hooks.patch` добавляет их
в `crates/equicord-loader`:

- **полноэкранные оверлей-модалки** (`overlay: true`) без нативной рамки, с
  `vw`/`vh`/`calc(...)`, `fitSquare`, абсолютным/процентным позиционированием,
  шириной границ, прозрачностью, кнопками-иконками с подсказками и кликабельными
  картинками;
- **маршрутизацию ввода** для колеса мыша, перетаскивания кропа и клавиш
  Escape/стрелок (на Linux x86-64) в открытую оверлей-модалку, включая
  подавление повторов удержанного Escape, чтобы закрытие лайтбокса не
  проваливалось в модалки под ним;
- **управление видимостью вкладки настроек** во время работы (`settingsTab.visible`
  и `equicord.setSettingsTabVisible`), а также `equicord.ui.redraw()` для
  обновления компонентов после асинхронных действий;
- **бинарное хранилище плагинов** (`equicord.blobs`), отдаваемое GPUI как
  `equicord/avatars/...`, начальный горизонтальный скролл для центрированных
  лент и правый клик по узлам;
- **хуки профиля и настроек**: кликабельные узлы и действия в секциях профиля,
  секции в полном профиле, а также узлы `image`/`scroll`/`badge`/`avatar`/
  `dot`/row/hover/action в COMPONENT-деревьях настроек;
- **без авторизации `fetch`-туннель** на Linux x86-64 (libcurl), чтобы пробы CDN
  и сравнение одинаковых картинок работали и там.

Патч не меняет сам Discord Phoenix — только загрузчик Equicord-2. Код плагина
и патч должны обновляться вместе: перегенерируйте патч из diff хоста при
изменении хуков загрузчика.

## Зеркала

- GitHub: <https://github.com/VelDanX/AvatarHistory>
- Codeberg: <https://codeberg.org/VelDanX/AvatarHistory>

## Где хранятся данные

Все данные хранятся локально. Метаданные истории — через DataStore Equicord-2
под теми же ключами, что и в классическом плагине, а локальные копии картинок —
обычными файлами в `~/.local/share/equicord/plugins-data/avatars/<owner>/`
через `equicord.blobs`. В облако ничего не синхронизируется.

| Ключ | Содержимое |
| ---- | ---------- |
| `vc-avh-history` | Запись пользователя: список аватаров (hash, timestamp, формат, размеры, вес файла) плюс `lastSeenAt` — когда последний раз подтверждался текущий аватар этого юзера. По этому знаку строится очередь фоновой проверки |
| `vc-avh-tracked` | Вручную отслеживаемые ID |

Старые хранилища мигрируются при первом запуске (принимаются и плоская карта
записей, и промежуточная форма `{version, users}`), после чего один раз
переписываются в актуальном формате.

Импорт архива принимает только картинки с заголовками PNG/GIF/WebP, игнорирует
неизвестные поля, будущие timestamp и небезопасные avatar ID. Лимиты: архив
1 ГБ, 100 000 записей и 10 000 пользователей; произвольные URL никогда не
загружаются.

## Особенности хоста Equicord-2

- Локальные копии — обычные файлы, отдаваемые через хук ассетов; настройка
  `objectUrlCacheLimit` ограничивает число декодированных копий, кэшируемых
  в памяти как data URL для быстрого Set avatar/экспорта.
- Data URL WebP не конвертируются в PNG при установке аватара; анимированные
  аватары сохраняют кадры при применении GIF.
- Лайтбокс поддерживает зум колесом/двойным кликом и перетаскивание;
  размытие фона, затемнение краёв ленты и CSS-переходы зума/ховера пока
  ограничены хостом. Меню Set avatar и More открываются встроенными панелями.
- Клавиатурные шорткаты лайтбокса используют маршрут клавиш оверлея из патча
  на Linux; на других хостах нужны события `equicord:keydown`.
- Мультиаккаунт Phoenix: загрузчик пока отдаёт одного глобального
  `currentUser` (`state.me`, перезаписывается последним `READY`). `trackSelf`,
  «Set as avatar» и проверки «вы» в профиле могут поэтому нацеливаться на
  фоновый аккаунт вместо активного окна, пока загрузчик не добавит привязку
  к активному аккаунту.

## Проверки

- `pnpm --dir plugins run check` и `pnpm --dir plugins run bundle` в чекауте Equicord-2.
- `git apply --check patches/equicord2-ui-hooks.patch` против соответствующего
  снимка хоста Equicord-2.
- Проверка в живом Phoenix: раскладка оверлей-лайтбокса, превью в профиле,
  зум колесом и двойным кликом, квадрат кропа, действия меню и навигации,
  панели подтверждения, обработка Escape, а также галерея, список
  отслеживаемых и экспорт/импорт в настройках.

## Лицензия

GPL-3.0-or-later — см. `LICENSE`.

## Структура проекта

```
avatarHistory/
├── index.ts                        # Точка входа: definePlugin, вкладка настроек, gateway, секция профиля, контекстные меню
├── patches/
│   └── equicord2-ui-hooks.patch    # Хост-патч Equicord-2: оверлей-модалки / UI / блобы / настройки
├── docs/screenshots/               # Скриншоты для README
│
├── src/
│   ├── config.ts                   # Константы: бюджет копий, таймаут CDN, интервалы
│   ├── services.ts                 # Старт/стоп загрузки стора и фоновой машинерии
│   ├── tracking.ts                 # Решение «отслеживать ли пользователя» и запись его аватаров
│   ├── poll.ts                     # Цели свипа и математика авто-интервала (чисто: без записи в настройки)
│   ├── contextMenu.ts              # Пункты меню: запомнить аватар, трекинг, синк, сброс истории
│   ├── settings.ts                 # definePluginSettings + миграция настройки интервала
│   ├── cdnUrl.ts                   # Сборка URL аватара на CDN (обычный и архивный)
│   │
│   ├── store/                      # Данные; импортировать только из store/index
│   │   ├── index.ts                # Barrel: переэкспорт хранилища, единственная точка импорта
│   │   ├── types.ts                # Ключи и типы (AvatarRecord, UserHistory, sameHash)
│   │   ├── history.ts              # История + lastSeenAt, миграция, отслеживаемые, подписки
│   │   ├── blobs.ts                # Локальные копии через equicord.blobs, бюджеты, data URL, пути
│   │   └── transfer.ts             # Экспорт / импорт истории архивом (zip)
│   │
│   ├── sync/                       # Синхронизация с Discord и CDN
│   │   ├── bgSync.ts               # Фоновая перепроверка: интервалы, stagger, backoff при 429
│   │   ├── gateway.ts              # Аватарки из гейтвей-потока самого клиента
│   │   └── image.ts                # Загрузка байтов, разбор размеров и data URL
│   │
│   └── ui/                         # Декларативный интерфейс (Equicord.UiNode)
│       ├── index.ts                # Barrel UI
│       ├── common.ts               # Общее форматирование, тосты/редрав, источники картинок
│       ├── avatarPlaceholder.ts    # Датированные заглушки «Invalid image»
│       ├── ProfileSection.ts       # Секция превью в профиле и обработка кликов
│       ├── TrackedUsersOverview.ts # Живой список отслеживаемых в настройках
│       ├── HistoryTransfer.ts      # Экспорт / импорт всей истории
│       ├── galleryStore.ts         # Записи галереи, выделение и состояние страниц
│       ├── AvatarGallery.ts        # Галерея с выделением, индикатор хранилища и окно галереи
│       ├── SettingsPage.ts         # Отдельная вкладка AvatarHistory
│       └── lightbox/
│           ├── Lightbox.ts         # Полноэкранный просмотрщик, лента, кроп, маршрут клавиш
│           └── actions.ts          # Скачивание, копия URL, применение аватара с кропом
│
└── LICENSE
```

Поток данных: `index.ts` → `services.ts` запускает `sync/` и `tracking.ts`;
те пишут в `store/`, а `ui/` читает оттуда через `store/index.ts`
(`getHistory`, `subscribeHistory` и helpers отслеживаемых). Прямые импорты из
отдельных файлов `store/` снаружи запрещены — так рефакторинг хранилища не
ломает остальной плагин.
