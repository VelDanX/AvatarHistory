# AvatarHistory

Vencord / Equicord userplugin that passively records avatar changes and lets you browse the history right from the user profile.

> **Client-side only.** Everything runs inside your running Discord client — there is no server component, no bot and no external service. While the client is closed or offline, the plugin does not run at all: no events, no sweeps, nothing recorded.
>
> What that costs you: after time away, **your own** history is restored in full (Discord keeps your old avatars server-side), and for **other users** only the avatar that is current *now* is discovered — intermediate changes are gone for good, because Discord exposes no avatar history for anyone but yourself. On the next launch the background sweep starts with whoever has gone longest unconfirmed, so the users most likely to have changed are checked first.

[![Vencord](https://img.shields.io/badge/Vencord-userplugin-5865F2?logo=vencord&logoColor=white)](https://docs.vencord.dev/plugins) [![Equicord](https://img.shields.io/badge/Equicord-userplugin-768AD4)](https://docs.equicord.org/plugins) [![TypeScript](https://img.shields.io/badge/TypeScript-6.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org) [![License](https://img.shields.io/badge/license-GPL--3.0--or--later-blue?logo=gnu&logoColor=white)](LICENSE) [![Version](https://img.shields.io/github/tag/VelDanX/AvatarHistory?label=version)](https://github.com/VelDanX/AvatarHistory/releases/tag/0.0.5) [![GitHub](https://img.shields.io/badge/repo-GitHub-181717?logo=github&logoColor=white)](https://github.com/VelDanX/AvatarHistory) [![Codeberg](https://img.shields.io/badge/mirror-Codeberg-2185D0?logo=codeberg&logoColor=white)](https://codeberg.org/VelDanX/AvatarHistory)

**English** · [Русский](#русский)

## Features

- Tracks your own avatar changes (toggle in settings)
- Track any user via right-click → "Track avatar changes"
- Optionally auto-track all your friends (toggle in settings)
- Background tracking: avatars of tracked users are re-checked periodically
- Settings show a live overview of tracked users (count + list, badges for friends/manual/you)
- Polite to the API: background checks are paced, capped per interval and back off automatically on rate limits
- Instant capture: any rendered avatar of a tracked user (member list, DMs, messages...) is recorded on the spot
- Guild member data is a source too: a tracked user's new avatar is recorded from member updates and member-list chunks, even before it is rendered — no extra API calls
- Syncs the whole list of your own previous avatars that Discord keeps server-side (`/users/@me/avatars`) — at startup or on demand from the context menu
- Profile section with a 4-avatar preview; click opens the fullscreen viewer
- Lightbox: navigate, download, copy URL, delete, "remember current avatar", and set one of your saved avatars as your profile picture (toolbar button or image right-click menu; animated ones need Nitro)
- Local copies (blobs, ≤ 10 MB each, within a configurable total cache budget) are saved the moment an avatar is seen and stay viewable without a network connection, even after the CDN drops it; older entries without a copy are repaired when you open the profile. The settings block shows current history/copy usage and stops adding new copies once the budget is reached; history records themselves are never removed by it
- Export / import history as JSON from the plugin settings (image data is embedded for entries that have a local copy)
- Auto-purge of your own records that no longer resolve on the CDN (at startup and on manual sync)

## Preview

**Right-click a user** — the plugin adds "Remember current avatar" (save the current avatar into the history) and "Track avatar changes" (start tracking this user's avatar changes):

![Context menu](docs/screenshots/context-menu.png)

**Profile section** — the user profile modal shows an "Avatar history" section and a preview of the last 4 avatars, each with its date as a tooltip. Every thumbnail is clickable and opens the gallery on that very avatar; the header opens it on the current one and carries the counter — "1 change" or "N changes". The newest preview is badged "Current", because history is stored newest first:

![Profile section](docs/screenshots/profile-section.png)

**Lightbox** — fullscreen viewer over the whole history: large preview, a "1 of N" counter, the record timestamp (UTC plus your local offset), the image size and the live zoom percentage on top, an action bar at the bottom (set as profile avatar, download, copy URL, delete, "More" menu), and a rail of all saved avatars below. The rail keeps the current avatar centred, scrolls horizontally with no visible scrollbar, and fades an edge whenever thumbnails are cut off on that side:

![Lightbox](docs/screenshots/lightbox.png)

**Image menu** — right-click the avatar inside the viewer for "Set as avatar", "Download", "Copy URL" and "Delete":

![Image menu](docs/screenshots/image-menu.png)

**Setting a saved avatar** — from the Lightbox you can apply any of your own stored avatars as your profile picture (toolbar button or image right-click menu; animated ones need Nitro). A confirmation asks first, the upload runs in place, and Discord confirms it with a green "Avatar updated" toast:

![Setting Avatar — confirm applying a stored avatar](docs/screenshots/set-avatar.jpg)
![Setting avatar — the upload runs in place](docs/screenshots/set-avatar-progress.jpg)
![Avatar updated — the green confirmation toast](docs/screenshots/avatar-updated.jpg)

**Zoom** — the fullscreen viewer magnifies an avatar inside its frame with the mouse wheel or a double-click, and shows the current percentage in the info pill while zoomed:

[![Set an avatar and zoom — scroll or double-click to magnify (video)](docs/screenshots/set-avatar-zoom.jpg)](docs/screenshots/set-avatar-zoom.mp4)

[![New preview video](docs/screenshots/Preview.png)](docs/screenshots/Preview.mp4)

## Settings

| Setting | Default | Description |
| ------- | ------- | ----------- |
| trackedOverview | — | Live overview of tracked users: count, list with source badges, copyable user IDs, per-user remove buttons |
| transfer | — | **Export all history (JSON)** and **Import (JSON)**: the whole history of every tracked user, one file. Local image copies are embedded on export and restored on import (only embedded `data:image/*` payloads, bounded file/record counts). Also shows history/copy/object-URL usage against the configured limits |
| cacheBudgetMegabytes | 512 | Total storage budget for local avatar copies, in MB (32–4096). When reached, new copies are skipped; existing copies and all history records stay |
| downloadConcurrency | 3 | Maximum simultaneous avatar image downloads (1–8). Lower is gentler on network/CPU; higher fills a large history faster |
| objectUrlCacheLimit | 64 | How many recently viewed images stay ready as in-memory object URLs (8–512). Visible thumbnails are kept regardless; closing the viewer releases them for eviction |
| trackSelf | ✔ | Track your own avatar changes |
| trackFriends | ✘ | Auto-track avatar changes of all your friends |
| pollTracked | ✔ | Periodically re-check tracked users' avatars in the background. If disabled, avatars of other tracked users only update when you view their profile |
| gatewaySync | ✔ | Also read avatars off Discord's gateway stream (`USER_UPDATE`, `GUILD_MEMBER_UPDATE`, `MESSAGE_CREATE`, `PRESENCE_UPDATES`): changes of tracked users are caught in the background, even for profiles you never open and messages you never scroll to. With this on, the Auto poll interval becomes a floor of 5 minutes — the sweep is a safety net for what events miss, not the primary source. With it off, none of these four events are read: the sweep, avatars the client renders, and your own avatar changes (trackSelf) are what remains |
| pollIntervalMode | Auto | Interval mode: **Auto** tunes the re-check interval to the number of tracked users (30 s – 30 min, or 5 min – 30 min with gatewaySync on); **Manual** shows a seconds input pre-filled with the interval Auto currently picks |
| pollIntervalSeconds | 30 s (Manual only) | Fixed re-check interval in seconds (30–1800) — only shown when the mode is set to Manual. Auto never overwrites it; it is yours |

The settings screen — toggles for tracking, a live overview of tracked users (avatars, names, source badges, copyable user IDs, per-user remove buttons), export / import of the whole history as JSON, and the poll interval mode:

![Settings](docs/screenshots/settings.png)

## Installation

Vencord is temporarily not supported. The plugin also goes into `src/userplugins/`.

> **Warning:** requires the developer build — production builds ship without userplugins.
>
> - Vencord (developer build): <https://docs.vencord.dev/installing/>
> - Equicord (developer build): <https://docs.equicord.org/plugins>

### Option 1: Clone

```
git clone https://github.com/VelDanX/AvatarHistory src/userplugins/avatarHistory
```

or via Codeberg:

```
git clone https://codeberg.org/VelDanX/AvatarHistory src/userplugins/avatarHistory
```

Then follow the [official Vencord custom plugins guide](https://docs.vencord.dev/plugins/developers/)
(`pnpm install && pnpm build`). The plugin is auto-discovered, no extra config needed.

### Option 2: Manual download

1. Download the ZIP from [GitHub](https://github.com/VelDanX/AvatarHistory) or [Codeberg](https://codeberg.org/VelDanX/AvatarHistory).
2. Unzip into `src/userplugins/` so the plugin ends up as `src/userplugins/avatarHistory` (a trailing `-main` suffix is fine).
3. Run `pnpm install && pnpm build` in the repo root.

## Mirrors

- GitHub: <https://github.com/VelDanX/AvatarHistory>
- Codeberg: <https://codeberg.org/VelDanX/AvatarHistory>

## Discord Phoenix (Sunbird)

A standalone Sunbird port for Discord Phoenix (the native Rust client) lives in
[`phoenix/avatarHistory.js`](phoenix/avatarHistory.js); see
[`phoenix/README.md`](phoenix/README.md) for install steps and differences
(metadata history + profile/menu UI; no local blobs or set-as-avatar yet).
Host-independent modules and adapter boundaries for a future Vencord/Equicord
Phoenix port are documented in [`docs/PORTING.md`](docs/PORTING.md).

## Data storage

All data stays local (IndexedDB via Vencord's DataStore). Nothing is synced to the cloud.

| Key | Content |
| --- | ------- |
| `vc-avh-history` | Per-user entry: the avatar records (hash, timestamp, format, dimensions) plus `lastSeenAt` — when this user's current avatar was last confirmed. That watermark is what orders the background sweep |
| `vc-avh-tracked` | Manually tracked user IDs |
| `vc-avh-blob:<userId>:<hash>` | Local image copy as a Blob (≤ 10 MB per copy, bounded by the total cache budget) |

Older stores are migrated on first start (the flat record map and the intermediate `{version, users}` shape are both accepted), then rewritten once in the current format.

JSON import accepts only embedded `data:image/{png,gif,webp}` payloads and ignores unknown fields, future timestamps and unsafe avatar IDs. Limits: 256 MB file, 100,000 records and 10,000 users; arbitrary URLs are never fetched.

## License

GPL-3.0-or-later — see `LICENSE`.

## Project structure

```
avatarHistory/
├── index.tsx                       # Entry point: definePlugin, context menus, flux hooks, start/stop
├── src/
│   ├── config.ts                   # Constants: copy budget, CDN timeout, intervals, CDN-URL marker
│   ├── services.ts                 # Start/stop of the background machinery (sniffer, sweep, store load)
│   ├── tracking.ts                 # The "should we track this user" decision and recording their avatar
│   ├── poll.ts                     # Sweep targets + Auto interval math (pure: no settings writes)
│   ├── contextMenu.tsx             # Menu items: remember avatar, track, sync, reset history
│   ├── settings.tsx                # definePluginSettings + interval-setting migration
│   ├── cdnUrl.ts                   # CDN avatar URL builder (regular and archived)
│   ├── style.css                   # Plugin styles
│   │
│   ├── store/                      # Data; import only from store/index
│   │   ├── index.ts                # Barrel: re-exports storage, the plugin's single import point
│   │   ├── types.ts                # DataStore keys and types (AvatarRecord, UserHistory, sameHash)
│   │   ├── history.ts              # History + lastSeenAt, store migration, tracked users, subscriptions, hooks
│   │   ├── blobs.ts                # Local copies: paced download, object URL, data URL, per-copy and total cache budgets
│   │   └── transfer.ts             # History export / import to JSON
│   │
│   ├── sync/                       # Syncing with Discord and the CDN
│   │   ├── sniffer.ts              # Interception of rendered avatars (resource timing + <img>)
│   │   ├── ownRequests.ts          # Ledger of CDN requests made by the plugin, excluded from passive sniffing
│   │   ├── recentSync.ts           # Your own past avatars from the server (/users/@me/avatars) + manual sync
│   │   ├── gateway.ts              # Avatars off the client's own gateway stream (FluxDispatcher, no socket of our own)
│   │   ├── bgSync.ts               # Background re-check: intervals, stagger, backoff on 429 (queue by staleness)
│   │   └── cdn.ts                  # HEAD check of an avatar on the CDN and cleanup of dead records (your own by default)
│   │
│   └── ui/                         # Interface
│       ├── ProfileSection.tsx      # "Avatar history" section with thumbnails in the profile
│       ├── TrackedUsersOverview.tsx# Live list of tracked users in settings
│       ├── HistoryTransfer.tsx     # Export / import of the whole history (settings block)
│       ├── useAvatarImage.ts       # Shared <img> source: CDN guess → off-screen probe → blob → dated placeholder
│       ├── avatarPlaceholder.ts    # Dated SVG shown when every source for a record is dead
│       └── lightbox/
│           ├── Lightbox.tsx        # Fullscreen viewer + openAvatarLightbox()
│           ├── useLightboxState.ts # State hook: index, records, keys and zone clicks
│           ├── LightboxToolbar.tsx # Action bar under the viewer
│           ├── AvatarRail.tsx      # Rail of all saved avatars
│           ├── ConfirmBar.tsx      # Inline confirmation of dangerous actions
│           ├── IconButton.tsx      # Icon button
│           ├── actions.ts          # Download, apply avatar, export/import
│           ├── gearMenu.tsx        # Gear menu: tracking, per-user history reset
│           └── imageMenu.tsx       # Right-click menu on the image inside the lightbox
│
├── docs/screenshots/               # Screenshots for the README
└── LICENSE
```

Data flow: `index.tsx` → `services.ts` starts `sync/` and `tracking.ts`; those write into
`store/`, and `ui/` reads from there through `store/index.ts` (the `useHistory` / `useTrackedUsers`
hooks). Direct imports from individual `store/` files elsewhere are forbidden — that way a storage
refactor cannot break the rest of the plugin.

---

## Русский

<a name="русский"></a>
Плагин для Vencord / Equicord: пассивно записывает смены аватаров и показывает историю прямо в профиле пользователя.

> **Только на стороне клиента.** Всё работает внутри запущенного клиента Discord — серверной части, бота и внешних сервисов нет. Пока клиент закрыт или не в сети, плагин не работает вообще: ни событий, ни фоновых проверок, ничего не записывается.
>
> Чем это приходится платить: после отсутствия **своя** история восстанавливается полностью (Discord хранит ваши старые аватары на своей стороне), а по **другим юзерам** обнаруживается только тот аватар, который актуален *сейчас*, — промежуточные смены теряются навсегда, потому что Discord не отдаёт историю аватаров никому, кроме вас. При следующем запуске фоновая проверка начинает с тех, кого дольше всего не перепроверяли, так что в первую очередь проверяются те, кто вероятнее всего изменился.

## Возможности

- Автоотслеживание смены своего аватара (тогл в настройках)
- Отслеживание любого пользователя через ПКМ → «Track avatar changes»
- Опциональное автоотслеживание всех друзей (тогл «Track friends»)
- Фоновое отслеживание: аватарки отслеживаемых юзеров периодически перепроверяются
- В настройках — живой обзор отслеживаемых (количество + список, бейджи «друг»/«вручную»/«вы»)
- Бережно к API: фоновые проверки идут с паузами, ограничены за интервал и сами отступают при рейт-лимитах
- Мгновенный захват: любая отрисованная аватарка отслеживаемого юзера (список участников, DM, сообщения...) попадает в историю сразу
- Данные участников сервера — тоже источник: новый аватар отслеживаемого юзера фиксируется из обновлений участников и чанков списка участников, ещё до отрисовки — без дополнительных запросов к API
- Синхронизация всего списка своих прошлых аватаров, которые хранит сервер Discord (`/users/@me/avatars`) — при старте или по запросу из контекстного меню
- Секция в профиле с превью 4 аватаров; клик открывает полноэкранный просмотр
- Лайтбокс: листание, скачивание, копия URL, удаление, «запомнить текущий аватар» и установка любого сохранённого своего аватара как аватар профиля (кнопка на панели или ПКМ по картинке; для анимированных нужен Nitro)
- Локальные копии (blobs, ≤ 10 МБ каждый, в пределах настраиваемого общего бюджета кэша) сохраняются в момент, когда аватар увиден, и остаются доступными без подключения к сети даже после удаления аватара с CDN; старые записи без копии докачиваются при открытии профиля. Блок настроек показывает текущее использование истории и копий и перестаёт добавлять новые копии при достижении бюджета; сами записи истории при этом не удаляются
- Экспорт / импорт истории в JSON из настроек плагина (данные картинок встраиваются для записей, у которых есть локальная копия)
- Автоочистка собственных записей, которых больше нет на CDN (при старте и при ручном синке)

## Превью

**Клик правой кнопкой по пользователю** — плагин добавляет пункты «Remember current avatar» (сохранить текущий аватар в историю) и «Track avatar changes» (начать отслеживать смены аватара):

![Контекстное меню](docs/screenshots/context-menu.png)

**Секция в профиле** — в модалке профиля отображается секция «Avatar history» и превью последних 4 аватаров, у каждого в подсказке дата. Кликабельна каждая миниатюра — она открывает галерею на своём аватаре; шапка открывает её на текущем аватаре и несёт счётчик — «1 change» или «N changes». Новейшее превью помечено бейджем «Current», потому что история хранится от новых к старым:

![Секция в профиле](docs/screenshots/profile-section.png)

**Галерея (лайтбокс)** — полноэкранный просмотр всей истории: крупный аватар, счётчик «1 of N», дата записи (UTC + локальный часовой пояс), размер картинки и текущий процент зума сверху, панель действий снизу (поставить как аватар профиля для своей истории, скачивание, копия URL, удаление, меню «More») и лента всех сохранённых аватаров. Лента держит текущий аватар по центру, прокручивается по горизонтали без видимого скроллбара и затемняет край, если с этой стороны аватары обрезаны:

![Лайтбокс](docs/screenshots/lightbox.png)

**Меню картинки** — ПКМ по аватару внутри просмотрщика: «Set as avatar», «Download», «Copy URL» и «Delete»:

![Меню картинки](docs/screenshots/image-menu.png)

**Установка сохранённого аватара** — прямо в лайтбоксе можно поставить любой из своих сохранённых аватаров как аватар профиля (кнопка на панели или ПКМ по картинке; для анимированных нужен Nitro). Сначала спрашивается подтверждение, загрузка идёт на месте, а Discord подтверждает зелёным уведомлением «Avatar updated»:

![Установка аватара — подтверждение применения сохранённого аватара](docs/screenshots/set-avatar.jpg)
![Установка аватара — загрузка идёт на месте](docs/screenshots/set-avatar-progress.jpg)
![Avatar updated — зелёное уведомление о подтверждении](docs/screenshots/avatar-updated.jpg)

**Зум** — полноэкранный просмотрщик увеличивает аватар внутри рамки колесом мыши или двойным кликом, а пока зум включён, в инфо-пилле сверху виден текущий процент:

[![Установка аватара и зум — скролл или двойной клик для увеличения (видео)](docs/screenshots/set-avatar-zoom.jpg)](docs/screenshots/set-avatar-zoom.mp4)

[![Новое превью видео](docs/screenshots/Preview.png)](docs/screenshots/Preview.mp4)

## Настройки

| Настройка | По умолчанию | Описание |
| --------- | ------------ | -------- |
| trackedOverview | — | Живой обзор отслеживаемых: количество, список с бейджами источника, копируемые UserID, кнопки удаления каждого пользователя |
| transfer | — | **Export all history (JSON)** и **Import (JSON)**: вся история всех отслеживаемых, одним файлом. Локальные копии картинок встраиваются при экспорте и восстанавливаются при импорте (только встроенные `data:image/*`, с ограничениями размера файла и числа записей). Также показывает записи, копии и object URL относительно настроенных лимитов |
| cacheBudgetMegabytes | 512 | Общий бюджет хранения локальных копий аватаров, МБ (32–4096). При достижении новые копии не сохраняются; существующие копии и все записи истории остаются |
| downloadConcurrency | 3 | Максимум одновременных загрузок изображений аватаров (1–8). Меньше — бережнее к сети и CPU; больше — быстрее наполняет большую историю |
| objectUrlCacheLimit | 64 | Сколько недавно просмотренных изображений остаются готовыми как object URL в памяти (8–512). Видимые миниатюры сохраняются в любом случае; закрытие просмотрщика освобождает их для вытеснения |
| trackSelf | ✔ | Отслеживать свой аватар |
| trackFriends | ✘ | Автоотслеживание аватаров всех друзей |
| pollTracked | ✔ | Периодически перепроверять аватарки отслеживаемых в фоне. Если выключено — аватарки других отслеживаемых обновляются только при просмотре их профиля |
| gatewaySync | ✔ | Дополнительно читать аватарки из гейтвей-потока Discord (`USER_UPDATE`, `GUILD_MEMBER_UPDATE`, `MESSAGE_CREATE`, `PRESENCE_UPDATES`): смены аватарок отслеживаемых ловятся в фоне, даже для профилей, которые ты не открывал, и сообщений, до которых не прокрутил. С включённой настройкой автоинтервал получает флор в 5 минут — свип становится страховкой на то, что события пропустили, а не основным источником. При выключении эти события не читаются вообще — остаются свип, аватарки, которые клиент отрисовал, и смены своего аватара (trackSelf) |
| pollIntervalMode | Auto | Режим интервала: **Auto** подстраивает интервал перепроверки под число отслеживаемых (30 с – 30 мин, а с gatewaySync — 5 мин – 30 мин); **Manual** показывает поле ввода секунд, подставленное с тем интервалом, который Auto выбирает сейчас |
| pollIntervalSeconds | 30 с (только Manual) | Фиксированный интервал перепроверки в секундах (30–1800) — показывается только в режиме Manual. Auto его не перезаписывает, это ваше значение |

Экран настроек — тоглы отслеживания, живой обзор отслеживаемых (аватары, имена, бейджи источника, копируемые UserID, кнопки удаления каждого пользователя), экспорт / импорт всей истории в JSON и режим интервала проверки:

![Настройки](docs/screenshots/settings.png)

## Установка

Vencord временно не поддерживается. Плагин кладётся в `src/userplugins/`.

> **Внимание:** нужна developer-сборка — в production-сборках плагинов нет.
>
> - Vencord (developer-сборка): <https://docs.vencord.dev/installing/>
> - Equicord (developer-сборка): <https://docs.equicord.org/plugins>

### Вариант 1: Клонирование

```
git clone https://github.com/VelDanX/AvatarHistory src/userplugins/avatarHistory
```

или через Codeberg:

```
git clone https://codeberg.org/VelDanX/AvatarHistory src/userplugins/avatarHistory
```

Затем следуйте [официальному гайду по плагинам Vencord](https://docs.vencord.dev/plugins/developers/)
(`pnpm install && pnpm build`). Плагин подхватывается автоматически.

### Вариант 2: Скачать вручную

1. Скачайте ZIP с [GitHub](https://github.com/VelDanX/AvatarHistory) или [Codeberg](https://codeberg.org/VelDanX/AvatarHistory).
2. Распакуйте в `src/userplugins/`, чтобы получилось `src/userplugins/avatarHistory` (суффикс `-main` тоже подходит).
3. Запустите `pnpm install && pnpm build` в корне репозитория.

## Зеркала

- GitHub: <https://github.com/VelDanX/AvatarHistory>
- Codeberg: <https://codeberg.org/VelDanX/AvatarHistory>

## Discord Phoenix (Sunbird)

Отдельный порт под Sunbird для Discord Phoenix (нативный Rust-клиент) лежит в
[`phoenix/avatarHistory.js`](phoenix/avatarHistory.js); подробности установки и
отличий — в [`phoenix/README.md`](phoenix/README.md) (история метаданных + UI в
профиле/меню; локальных копий картинок и установки аватара пока нет).

## Где хранятся данные

Все данные хранятся локально (IndexedDB через DataStore Vencord). В облако ничего не синхронизируется.

| Ключ | Содержимое |
| ---- | ---------- |
| `vc-avh-history` | Запись пользователя: список аватаров (hash, timestamp, формат, размеры) плюс `lastSeenAt` — когда последний раз подтверждался текущий аватар этого юзера. Именно по этому знаку строится очередь фоновой проверки |
| `vc-avh-tracked` | Вручную отслеживаемые ID |
| `vc-avh-blob:<userId>:<hash>` | Локальная копия изображения как Blob (≤ 10 МБ на копию, ограничено общим бюджетом кэша) |

Старые хранилища мигрируются при первом запуске (принимаются и плоская карта записей, и промежуточная форма `{version, users}`), после чего один раз переписываются в актуальном формате.

Импорт JSON принимает только встроенные `data:image/{png,gif,webp}`, игнорирует неизвестные поля, будущие timestamp и небезопасные avatar ID. Лимиты: файл 256 МБ, 100 000 записей и 10 000 пользователей; произвольные URL никогда не загружаются.

## Лицензия

GPL-3.0-or-later — см. `LICENSE`.

---

## Структура проекта

```
avatarHistory/
├── index.tsx                       # Точка входа: definePlugin, контекстные меню, flux-хукеры, start/stop
├── src/
│   ├── config.ts                   # Константы: бюджет копии, таймаут CDN, интервалы, маркер CDN-URL
│   ├── services.ts                 # Старт/стоп фоновой машинерии (снайфер, опрос, загрузка стора)
│   ├── tracking.ts                 # Решение «отслеживать ли пользователя» и запись его аватаров
│   ├── poll.ts                     # Цели свипа и математика авто-интервала (чисто: без записи в настройки)
│   ├── contextMenu.tsx             # Пункты меню: запомнить аватар, трекинг, синк, сброс истории
│   ├── settings.tsx                # definePluginSettings + миграция настройки интервала
│   ├── cdnUrl.ts                   # Сборка URL аватара на CDN (обычный и архивный)
│   ├── style.css                   # Стили плагина
│   │
│   ├── store/                      # Данные; импортировать только из store/index
│   │   ├── index.ts                # Barrel: переэкспорт storage, единственная точка импорта для плагина
│   │   ├── types.ts                # Ключи DataStore и типы (AvatarRecord, UserHistory, sameHash)
│   │   ├── history.ts              # История + lastSeenAt, миграция хранилища, отслеживаемые, подписки, хуки
│   │   ├── blobs.ts                # Локальные копии: загрузка с ограничением параллелизма, object URL, data URL, лимиты на копию и общий кэш
│   │   └── transfer.ts             # Экспорт / импорт истории в JSON
│   │
│   ├── sync/                       # Синхронизация с Discord и CDN
│   │   ├── sniffer.ts              # Перехват отрисованных аватаров (resource timing + <img>)
│   │   ├── ownRequests.ts          # Журнал собственных CDN-запросов плагина, исключённых из пассивного перехвата
│   │   ├── recentSync.ts           # Свои прошлые аватары с сервера (/users/@me/avatars) + ручной синк
│   │   ├── gateway.ts              # Аватарки из гейтвей-потока самого клиента (FluxDispatcher, без своего сокета)
│   │   ├── bgSync.ts               # Фоновая перепроверка: интервалы, stagger, backoff при 429 (очередь — по давности)
│   │   └── cdn.ts                  # HEAD-проверка аватара на CDN и очистка битых записей (по умолчанию у себя)
│   │
│   └── ui/                         # Интерфейс
│       ├── ProfileSection.tsx      # Секция «Avatar history» с миниатюрами в профиле
│       ├── TrackedUsersOverview.tsx# Живой список отслеживаемых в настройках
│       ├── HistoryTransfer.tsx     # Экспорт / импорт всей истории (блок в настройках)
│       ├── useAvatarImage.ts       # Общий src для <img>: догадка CDN → офскрин-проба → блоб → датированная заглушка
│       ├── avatarPlaceholder.ts    # SVG с датой записи, когда не сработал ни один источник
│       └── lightbox/
│           ├── Lightbox.tsx        # Полноэкранный просмотрщик + openAvatarLightbox()
│           ├── useLightboxState.ts # Хук состояния: индекс, записи, клавиши и клики по зонам
│           ├── LightboxToolbar.tsx # Панель действий под просмотрщиком
│           ├── AvatarRail.tsx      # Лента всех сохранённых аватаров
│           ├── ConfirmBar.tsx      # Инлайн-подтверждение опасных действий
│           ├── IconButton.tsx      # Кнопка-иконка
│           ├── actions.ts          # Скачивание, применение аватара, экспорт/импорт
│           ├── gearMenu.tsx        # Меню шестерёнки: трекинг, очистка истории пользователя
│           └── imageMenu.tsx       # ПКМ по картинке внутри лайтбокса
│
├── docs/screenshots/               # Скриншоты для README
└── LICENSE
```

Поток данных: `index.tsx` → `services.ts` запускает `sync/` и `tracking.ts`; те пишут в
`store/`, а `ui/` читает оттуда через `store/index.ts` (хуки `useHistory` / `useTrackedUsers`).
Прямые импорты из отдельных файлов `store/` снаружи запрещены — так рефакторинг хранилища
не ломает остальной плагин.