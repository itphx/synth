# ADR-165: UI-панели аддонов — provides.ui, прокси через origin Synth и мост postMessage

> **Статус:** ✅ Реализовано
> **Дата:** 2026-12-28
> **Источник:** PROP-165 (принят 2026-12-28; файл удалён после принятия).
> **Обновлено:** 2026-12-29 — `provides.ui.singleTab` (одна кнопка на рейке и одна вкладка `addon-<pack>`; включён в `synth-media`/`synth-slides`), контракт встроенности моста v1 (три состояния аддона `standalone`/`hosted`/`embedded`; `synth:context` получил `host`/`embedded`/`base`/`hostVersion?`, протокол остаётся 1; `embed=1` — только подсказка), доработки аддонов (`synth-slides`, `synth-media`), контракт в `synth-addon-template` (`docs/contract.md` §4.2). Ранее (2026-12-28) — разделение по решению владельца: часть о рабочей области (две секции вкладок, мобильный пейджер) вынесена в [ADR-166](./adr-166-workspace-columns-panel-rails.md); здесь — только UI-панели аддонов. Имя файла сохранено (ADR-файлы не переносятся).
> **Связано:** [ADR-019](./adr-019-react-spa.md), [ADR-024](./adr-024-eventhub-transport.md), [ADR-044](./adr-044-mobile-adaptive-ui-pwa.md), [ADR-086](./adr-086-extensibility-plugins-editions.md), [ADR-090](./adr-090-extension-api.md), [ADR-094](./adr-094-observability-metrics.md), [ADR-095](./adr-095-god-object-decomposition.md), [ADR-099](./adr-099-egress-tls-trust.md), [ADR-100](./adr-100-extension-packs-pipelines.md), [ADR-106](./adr-106-authority-layer.md), [ADR-132](./adr-132-ui-terminal.md), [ADR-140](./adr-140-project-access-sharing.md), [ADR-151](./adr-151-vault-secrets-layer.md), [ADR-153](./adr-153-secret-references.md), [ADR-154](./adr-154-archive-favorites-completed.md), [ADR-162](./adr-162-project-event-channel.md), [ADR-164](./adr-164-pack-mcp-secrets.md), [ADR-166](./adr-166-workspace-columns-panel-rails.md).
> Спецификации: [docs/API_V2.md](../API_V2.md) §5.33/§5.49, [docs/ui/features.md](../ui/features.md), `packages/ui/AGENTS.md`.

## Контекст

У аддонов (`synth.pack` `kind: addon`) не было UI-слота в Extension API: их UI жил на
собственном origin со своим логином. Референс (openchamber — sandbox-iframe с
postMessage-мостом) показывает рабочее направление: UI аддона встраивается в Synth
через его же origin. Рабочая область Synth (две секции вкладок центра, мобильный
пейджер) — предмет [ADR-166](./adr-166-workspace-columns-panel-rails.md); здесь — UI-панели аддонов.
Аддон с несколькими панелями давал на рейке и в центре по кнопке/вкладке на панель, хотя
панели одного аддона — разделы одного UI (каталог/показ/комнаты у slides, черновики/идеи/
публикации у media); кроме того, у аддона нет способа надёжно понять, встроен ли он (iframe
Synth) или открыт как самостоятельный сайт/через прокси-домен.

## Решение

1. **UI-панели аддонов.** В `synth.pack` → `provides.ui = { basePath, singleTab?, panels: [{ id, title,
   icon?, path, scope: 'global'|'project'|'session' }] }` (строгая схема, id уникален;
   `singleTab` — opt-in, дефолт `false`: отсутствие нормализуется в `false` —
   `normalizePackUi`, не-булево значение отвергается строгой схемой); DTO пака отдаёт `ui`
   (если панели есть; содержит `basePath`, `singleTab`, `panels`) и `uiBaseUrl`. **`uiBaseUrl`**
   (адрес стенда аддона) — поле записи пака, не манифест; задаётся только ADMIN:
   `PUT /api/v2/packs/:name/ui-base-url` (`uiGuard` = `approveGuard`), в теле установки
   `POST /packs` поле тоже допускается только ADMIN (scoped-кредит → 403).
   Человекочитаемая ссылка на панель: вкладка центра `addon-panel`
   (`data: { addonPack, addonPanelId }`), id `addon-<pack>-<panel>` (обычный пак) или
   `addon-<pack>` (`singleTab`), открывается из админ-раздела «Аддоны» → «Панели UI» →
   «Открыть в секции».
2. **`provides.ui.singleTab` — одна кнопка и одна вкладка на аддон** (решение владельца
   2026-12-29; включено в манифестах `synth-media` и `synth-slides`).
   - На рейке панелей — **одна кнопка на пак** (entry-панель = `panels[0]`, пин — по её id),
     в центре — одна вкладка `addon-<pack>`; панели — точки входа/маршруты внутри неё
     (`data.addonPanelId`). В ПКМ-меню кнопки рейки нет пунктов «Открыть в соседней
     секции/внизу» (вкладка одна).
   - Клик по кнопке рейки при уже открытой вкладке — только **фокус**, раздел внутри аддона
     не сбрасывается (`openAddonPanel(..., { singleTab: true })` не пересоздаёт `data`/iframe).
   - **Глубинная ссылка** («Аддоны» → «Панели UI», `navigate: true`) меняет
     `data.addonPanelId`/`title` вкладки — `AddonPanelTab` пересчитывает URL, iframe
     перезагружается на путь панели.
   - **Свёртка сохранённых вкладок:** `addon-<pack>-<panel>` → `addon-<pack>`
     (`reconcileSingleAddonTabs`/`collapseAddonTabs`, идемпотентно; вызывается после загрузки
     каталога UI-панелей в `useAddonUiCatalog`) — дубли удаляются, активная вкладка
     перенаправляется на оставленную.
   - Обычные паки (без `singleTab`) — как раньше: вкладка на панель, кнопка на панель.
   - `GET /api/v2/addons/ui-catalog` и DTO `/packs` (`ui`) отдают `singleTab`.
3. **Прокси через origin Synth** — `/api/v2/addons/:name/ui/*` (`requireAuth`, любой
   аутентифицированный): fail-closed 404, если пак не active / `ui.panels` пуст /
   `uiBaseUrl` не задан; цель — только `uiBaseUrl` + `basePath` + остаток пути
   (нормализация, запрет `..`/`%2e%2e`/`\\`/`//` → 400); форвард через
   `fetchWithEgressGuard` с политикой `egress.tools`, `stopOnRedirect: true` (редиректы
   не следятся сервером; `Location` переписывается на префикс прокси) и пиннингом адреса
   соединения; запрещённый политикой хост → 403 `ADDON_UI_EGRESS_BLOCKED`, журнал egress —
   scope `addons`. Заголовки запроса: убрать `Cookie/Authorization/Origin/Referer/Host`;
   добавить `X-Synth-Proxy: 1`, `X-Synth-User`, `X-Synth-Roles`, `X-Synth-Theme`,
   `X-Synth-Base` (`/api/v2/addons/<name>/ui`) и `Authorization: Bearer` — vault-секрет
   `pack-<slug>-<hash>-uiToken`. `projectId`/`sessionId` — только query-параметры iframe и
   мост `synth:context` (неподтверждаемый контекст — не заголовки и не журнал). Ответ:
   стрим тела (SSE — обычный стрим, WebSocket — отдельная задача), снять `X-Frame-Options`
   и `Set-Cookie`, вырезать `frame-ancestors` из всех политик CSP, `Location` — на префикс
   прокси.
4. **Мост postMessage v1** — контракт `packages/shared/src/types/addon-bridge.ts` (zod,
   **протокол остаётся 1**, изменения аддитивны):
   `synth:hello` (iframe → parent, `{ protocol: 1 }`) → parent шлёт `synth:context`
   (`host: 'synth'`, `embedded: true`, `base` — публичный префикс прокси панели без
   хвостового `/`, например `/api/v2/addons/synth-media/ui`, `hostVersion?` — версия Synth
   (если мета инстанса уже загружена, без нового запроса), `theme`, `locale`, `device`,
   `projectId?`, `sessionId?`); `synth:theme` — смена темы вживую; `synth:navigate`
   (`session|file|tab|project`), `synth:toast` (`text`, уровень в поле `level`),
   `synth:resize`, `synth:openExternal` (только http(s)). Проверка:
   `event.source === iframe.contentWindow` **и** `event.origin === window.location.origin`,
   `targetOrigin` — origin Synth.
5. **Три состояния аддона и контракт встроенности.**
   - `standalone` — аддон открыт на своём домене (свой вход/тема);
   - `hosted` — аддон открыт через прокси Synth, но не внутри iframe UI Synth (например,
     по кнопке «Открыть в новой вкладке»);
   - `embedded` — аддон внутри iframe UI Synth **и получил `synth:context`** после
     `synth:hello`. `embed=1` в query — только подсказка для первой отрисовки, не
     доказательство встроенности; признак встроенности — факт получения контекста
     (`host: 'synth'`, `embedded: true`, `base`).
   - «Открыть в новой вкладке» открывает прокси-URL **без** `embed=1` (то есть `hosted`);
     iframe — с `embed=1`.
   - Контракт описан для авторов аддонов в шаблоне `synth-addon-template` —
     `docs/contract.md` §4.2 (и его EN-версия).
6. **Аддоны.**
   - `synth-slides`: исправлены опечатки в мосте (обращения к `window.location` и `event`
     — ранее имена были склеены в одну строку);
     светлая палитра `:root[data-theme=light]` в `templates/shell.html` (и в `catalog.html`/
     `login.html`), живое переключение по `synth:theme`; на `synth:context` выставляются
     `data-synth-host="synth"` и `data-synth-embedded="1"`; HUD показа: ссылка «← Каталог»
     (`{{BASE}}/`) видна и в standalone, и в embed; в `body.embed` скрываются только `.hint`,
     `.syncbtn`, `.notesbar`, `.help` (счётчик/прогресс/ссылка остаются); печать скрывает HUD.
   - `synth-media`: окружение по handshake (`SynthEnvironment = standalone | hosted | embedded`,
     `useSynthEnvironment`, `initSynthEnvironment`, таймаут 2000 мс → `hosted`);
     `EmbeddedAccessDenied` в `hosted`/`embedded`, `LoginPage` только в `standalone`;
     персистенция темы только в `standalone`; `sendSynthToast` только в `embedded`;
     pre-paint в `index.html` учитывает прокси-путь `/api/v2/addons/`.
   - Оба аддона объявляют `provides.ui.singleTab: true`.
7. **Контракт аддона (embedded-режим):** UI работает под произвольным base path (все URL —
   от base; synth-media — относительный base/API base, synth-slides — `{{BASE}}` из
   `X-Synth-Base`), принимает `X-Synth-Proxy` + `X-Synth-*` + токен и не показывает
   собственный логин (в `embedded`/`hosted` — `EmbeddedAccessDenied`, вход — только в
   `standalone`), не ставит cookie, не запрещает фрейминг; proxy-auth (ADMIN/LEAD →
   editor, иначе reviewer/viewer).
8. **Границы доверия.** Iframe same-origin без `sandbox` ⇒ код аддона имеет доступ к origin
   Synth (DOM, API с cookie пользователя) — принятый риск при доверии «установлен и одобрен
   ADMIN» (как у плагинов в процессе ядра). CSP Synth (`frame-ancestors 'self'`) same-origin
   iframe разрешает — не меняется. В managed реестр паков (`GET /api/v2/packs`) ADMIN-only ⇒
   в v1 панели открываются из «Аддоны» (ADMIN), прокси при этом доступен любому
   аутентифицированному.

## Альтернативы

| Вариант | Почему нет |
|---|---|
| iframe на origin аддона | Cookie/SSO, `X-Frame-Options`/CSP аддона, отдельные origin'ы в K8s |
| Отдельный origin на аддон | Чище по изоляции, но DNS/ingress и cross-origin iframe; не v1 |
| Прокси с переписыванием HTML/JS | Хрупко; вместо этого base-path в аддоне |
| Мост с capability-системой (как openchamber) | В v1 не нужен: набор действий фиксированный и безопасный |
| «Встроенность» определять по query `embed=1` | Это подсказка первой отрисовки: аддон на своём домене или через прокси в новой вкладке тоже мог бы получить `embed`; доказательство — `synth:context` (`embedded: true`) по рукопожатию |
| Протокол моста v2 под новые поля | Новые поля аддитивны и обратно совместимы — протокол остаётся 1 |
| Вкладка на каждую панель (без `singleTab`) как единственный режим | Оставлено дефолтом для обычных паков; у аддонов, где панели — разделы одного UI, это лишние кнопки/вкладки; `singleTab` — opt-in (+ сворачивание старых вкладок) |

## Последствия

- Аддоны получили UI-панели без собственного origin: synth-media — «Черновики», «Идеи»,
  «Публикации»; synth-slides — «Каталог», «Показ», «Комнаты»; у обоих — `singleTab` (одна
  кнопка на рейке и одна вкладка `addon-<pack>`).
- Вкладка `addon-panel` добавлена в реестр типов вкладок центра (`CENTER_TAB_TYPES`,
  ADR-166); новые типы добавляются одной записью. Для `singleTab` id вкладки —
  `addon-<pack>`, сохранённые вкладки `addon-<pack>-<panel>` сворачиваются после загрузки
  каталога (идемпотентно).
- `synth:context` расширен аддитивно (`host`, `embedded`, `base`, `hostVersion?`) — протокол 1;
  старые аддоны поля игнорируют, новые определяют `embedded` только по контексту.
- «Открыть в новой вкладке» открывает прокси-URL без `embed=1` (`hosted`).
- `GET /api/v2/addons/ui-catalog` и DTO `/packs` отдают `singleTab` (ADR-166 §5).
- Локальный/приватный адрес аддона требует исключения в `egress.tools` (хосты
  `synth-media`, `synth-slides` на test добавлены в `exceptions`).
- Аудит открытий панелей не ведётся; в журнале egress — scope `addons` (`actor`, `host`,
  без `projectId`/`sessionId`).
- **Отложено:** плавающие окна, WebSocket-прокси, capability-система моста.

## Статус в коде

- `shared`: `types/pack.ts` + `types/pack-ui.ts` (`provides.ui`: `basePath`, `singleTab`
  (дефолт `false`), `panels`; `normalizePackUi`), `types/addon-bridge.ts` (мост:
  `synth:context` — `host`, `embedded`, `base`, `hostVersion?`), `types/egress.ts` (scope `addons`).
- `core`: `server/routes/addon-ui.ts` (прокси, `mountAddonUiRoutes`; `GET /addons/ui-catalog` —
  `singleTab` в `AddonUiCatalogPack`), `pack-dto.ts`/`packs.ts` (DTO пака с `ui.singleTab`,
  `PUT /:name/ui-base-url`, `uiBaseUrl` в установке — ADMIN), `pack-manifest.ts`,
  `engine/net/egress-guard.ts` (`stopOnRedirect`); `storage/ports/pack-repository.ts`
  (`uiBaseUrl`); `engine/net` — политика `egress.tools`. `backend`: монтирование
  `/api/v2/addons` (requireAuth), перепись доступа.
- `storage-postgres`: миграция `067-pack-ui-base-url` (`ui_base_url`).
- `ui`: `components/addon/AddonPanelTab.tsx` (iframe — с `embed=1`, «Открыть в новой вкладке» —
  без `embed` (`externalUrl`); `base` и `hostVersion` в `synth:context`; пересчёт URL при смене
  `addonPanelId` у `singleTab`), `lib/addonBridge.ts` (`buildAddonPanelUrl` c `embed?: boolean`,
  `scopeAddonContext` с `base`/`hostVersion`), `lib/addonTabs.ts` (`addonTabId`,
  `addonPanelTab`, `openAddonPanel(pack, panel, { singleTab, navigate })`,
  `reconcileSingleAddonTabs`), `hooks/useAddonUiCatalog.ts` (свёртка вкладок после загрузки
  каталога), `stores/packsStore.ts`/`hooks/usePacks.ts`, `lib/api/packs.ts` (`PackUiProvides.singleTab`,
  `AddonUiCatalogEntry.singleTab`), `components/settings/AddonPackUiSection.tsx` (подсказка
  `addons.packs.ui.singleTabHint`, «Открыть в секции» с `navigate: true`, пин — только entry-панель
  у `singleTab`), `components/layout/centerTabTypes.tsx` (`addon-panel`), `CenterTabs.tsx`
  (иконка панели из манифеста, пин по entry-панели для `singleTab`), `PanelRail.tsx`
  (одна кнопка на `singleTab`-пак), `stores/centerTabsActions.ts` (`collapseAddonTabs`), i18n ru/en.
- аддоны: `synth-media` и `synth-slides` — `provides.ui` (+ `singleTab`), base-path,
  контракт встроенности (три состояния, handshake, `EmbeddedAccessDenied`), proxy-auth;
  `synth-addon-template` — `docs/contract.md` §4.2 (+ EN).
- тесты: `core/src/server/routes/addon-ui.test.ts` (`singleTab` в каталоге),
  `packs-ui.test.ts` (`singleTab` в DTO), `core/src/server/service-projection-census.test.ts`,
  `backend/src/app/route-access-census.test.ts`, `shared/src/types/addon-bridge.test.ts`,
  `ui/src/lib/addonBridge.test.ts`, `lib/addonTabs.test.ts` (`singleTab`, свёртка),
  `components/addon/AddonPanelTab.test.tsx` (hosted-URL, `hostVersion`, пересчёт URL),
  `components/settings/AddonPackUiSection.test.tsx`, `components/layout/PanelRail.test.tsx`,
  `stores/packsStore.test.ts`.

## История

- 2026-12-17 — PROP-165 создано по итогам обсуждения владельца (решения 1–14).
- 2026-12-28 — этапы 1–4 реализованы (0.14.12), аддоны подключены на test; PROP-165 → ADR-165.
- 2026-12-28 — разделение: рабочая область (две секции, мобильный пейджер) вынесена в ADR-166; здесь — только UI-панели аддонов.
- 2026-12-29 — `provides.ui.singleTab`: одна кнопка на рейке и одна вкладка `addon-<pack>`, панели — разделы внутри неё; глубинная ссылка (`navigate: true`) меняет раздел; свёртка сохранённых вкладок `addon-<pack>-<panel>` → `addon-<pack>`; `singleTab` в `GET /api/v2/addons/ui-catalog` и DTO `/packs`; включён в `synth-media`/`synth-slides`.
- 2026-12-29 — мост v1 аддитивно: `synth:context` получил `host: 'synth'`, `embedded: true`, `base`, `hostVersion?`; три состояния аддона (`standalone`/`hosted`/`embedded`), `embed=1` — только подсказка, встроенность — по полученному контексту; «Открыть в новой вкладке» — без `embed=1`; контракт в `synth-addon-template` (`docs/contract.md` §4.2, + EN).
- 2026-12-29 — `synth-slides` (опечатки моста, светлая палитра и живое переключение темы, `data-synth-host`/`data-synth-embedded`, HUD и печать) и `synth-media` (окружение по handshake, `EmbeddedAccessDenied`, тема/тост только в своих режимах, pre-paint с прокси-путём).
