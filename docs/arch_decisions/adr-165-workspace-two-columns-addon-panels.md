# ADR-165: UI-панели аддонов — provides.ui, прокси через origin Synth и мост postMessage

> **Статус:** ✅ Реализовано
> **Дата:** 2026-12-28
> **Источник:** PROP-165 (принят 2026-12-28; файл удалён после принятия).
> **Обновлено:** 2026-12-30 — границы доверия переписаны по итогам аудита 0.14.12 (находки F1–F4): панель аддона встраивается в `sandbox` **без** `allow-same-origin` (opaque origin `'null'`), доступ к прокси — по короткоживущему capability-токену панели (`POST /api/v2/addons/:name/ui-session`, `Authorization: Bearer synth_uipt_…`, TTL 3600 с, привязка к паку и пользователю; для `GET`/`HEAD`-подзапросов и навигаций — та же cookie `synth_addon_ui`, `HttpOnly; Secure; SameSite=None`, `Path` — прокси пака) и CORS только для `Origin: null`; прокси применяет проекцию service-key (`checkServiceProjectProjection`, fail-closed), строго переписывает `Location` (иначе 502 `ADDON_UI_UNAVAILABLE`), нормализует path traversal до неподвижной точки; `clipboard-read` убран; мост — `synth:context.token?` и `sendContext()` для продления токена, `targetOrigin: '*'`, приём `origin === 'null'` при обязательном `source === iframe.contentWindow`. Ранее (2026-12-29) — `provides.ui.singleTab` (одна кнопка на рейке и одна вкладка `addon-<pack>`; включён в `synth-media`/`synth-slides`), контракт встроенности моста v1 (три состояния аддона `standalone`/`hosted`/`embedded`; `synth:context` получил `host`/`embedded`/`base`/`hostVersion?`, протокол остаётся 1; `embed=1` — только подсказка), доработки аддонов (`synth-slides`, `synth-media`), контракт в `synth-addon-template` (`docs/contract.md` §4.2). Ранее (2026-12-28) — разделение по решению владельца: часть о рабочей области (две секции вкладок, мобильный пейджер) вынесена в [ADR-166](./adr-166-workspace-columns-panel-rails.md); здесь — только UI-панели аддонов. Имя файла сохранено (ADR-файлы не переносятся).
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
3. **Прокси через origin Synth** — `/api/v2/addons/:name/ui/*` (guard фабрики:
   cookie-сессия `requireAuth` **или** панельный токен, см. ниже): fail-closed 404, если пак
   не active / `ui.panels` пуст / `uiBaseUrl` не задан; **service-key с непустым
   `allowedProjects` — fail-closed `403 PROJECT_FORBIDDEN`** (`checkServiceProjectProjection(c)`
   без `projectId`, как у каталога: прокси — instance-операция, читает instance-секрет
   пака). Цель — только `uiBaseUrl` + `basePath` + остаток пути: запрет `..` (включая
   percent-encoded `%2e%2e`), `\\`, NUL/управляющих, абсолютных URL/`//` → 400
   `ADDON_UI_BAD_PATH`; декодирование остатка идёт **до неподвижной точки** с жёстким
   пределом (8 итераций, 4096 байт) — предел не сошёлся/пусто/длиннее → небезопасно.
   Форвард через `fetchWithEgressGuard` с политикой `egress.tools`, `stopOnRedirect: true`
   (редиректы не следятся сервером) и пиннингом адреса соединения; запрещённый политикой
   хост → 403 `ADDON_UI_EGRESS_BLOCKED`, журнал egress — scope `addons`.
   - **Аутентификация прокси:** cookie-сессия (`guard` фабрики) **или** панельный токен
     `Authorization: Bearer synth_uipt_…` (in-memory хранилище фабрики
     `addon-ui-tokens.ts`, TTL 3600 с, запись привязана к паку из пути и пользователю
     `userId`/`username`/`roles`; невалидный/чужой пак/истёкший токен → **401**, без
     отката на cookie). Токен выдаёт `POST /api/v2/addons/:name/ui-session` (guard —
     только cookie-сессия, 404 как у прокси, 403 для service-key с `allowedProjects`;
     ответ `{ token, expiresAt }` и `Set-Cookie` панельной cookie) — он нужен
     sandboxed-iframe (opaque origin, cookie Synth не уходят). **Панельная cookie**
     `synth_addon_ui` (тот же capability-токен; `Path=/api/v2/addons/<name>/ui`,
     `Max-Age` = TTL токена, `HttpOnly; SameSite=None; Secure`) принимается прокси
     **только на `GET`/`HEAD`** — ею идут подзапросы (`script`/`css`/`img`) и
     навигации-ссылки sandboxed-iframe, куда `Authorization` не подставить; запись
     токена проверяется `tokenStore.resolve` с привязкой к паку, пользователь
     восстанавливается из неё. Протухшая/битая/чужая cookie не даёт **401** сама по
     себе — запрос проваливается в штатный `guard` (cookie-сессия Synth); мутации
     (не `GET`/`HEAD`) панельную cookie не принимают вовсе (только Bearer или сессия).
     Невалидный Bearer `synth_uipt_…` — по-прежнему **401** fail-closed даже при
     валидной cookie/сессии.
   - **CORS — только на путях прокси и только для `Origin: null`** (`addon-ui-cors.ts`):
     preflight `OPTIONS` до guard → 204 (`Access-Control-Allow-Origin: null`,
     `Access-Control-Allow-Methods/Headers`, `Access-Control-Max-Age`;
     `Access-Control-Allow-Credentials` **не** ставится), обычные ответы —
     `Access-Control-Allow-Origin: null`, `Vary: Origin`, `Access-Control-Expose-Headers`;
     при ином `Origin` CORS-заголовков нет. Глобальный CORS приложения пути прокси не
     обрабатывает (`createAddonUiAwareCors`), а общий fail-closed гейт откладывает
     аутентификацию только для этих путей (`isAddonUiDeferredAuthRequest`: `OPTIONS` с
     `Origin: null`, `Origin: null`/панельный токен, либо панельная cookie на `GET`/`HEAD`).
   - Заголовки запроса: убрать `Cookie/Authorization/Origin/Referer/Host` (в т.ч.
     панельный токен клиента в прокси не форвардится); добавить `X-Synth-Proxy: 1`,
     `X-Synth-User`, `X-Synth-Roles` (из записи панельного токена либо cookie-сессии),
     `X-Synth-Theme`, `X-Synth-Base` (`/api/v2/addons/<name>/ui`) и `Authorization: Bearer`
     — vault-секрет `pack-<slug>-<hash>-uiToken`. `projectId`/`sessionId` — только
     query-параметры iframe и мост `synth:context` (неподтверждаемый контекст — не заголовки
     и не журнал). Ответ: стрим тела (SSE — обычный стрим, WebSocket — отдельная задача),
     снять `X-Frame-Options` и `Set-Cookie`, вырезать `frame-ancestors` из всех политик CSP.
   - **`Location` — строго** (`rewriteAddonLocation` → `string | null`): переписывается на
     префикс прокси только абсолютный URL на origin `uiBaseUrl` под `basePath` либо
     path-absolute под `basePath`; всё прочее (чужой origin, path-absolute вне `basePath`,
     `//host`, не-HTTP схема, невалидный URL, относительный путь) → **502
     `ADDON_UI_UNAVAILABLE`** — чужой редирект наружу не отдаётся.
4. **Мост postMessage v1** — контракт `packages/shared/src/types/addon-bridge.ts` (zod,
   **протокол остаётся 1**, изменения аддитивны):
   `synth:hello` (iframe → parent, `{ protocol: 1 }`) → parent шлёт `synth:context`
   (`host: 'synth'`, `embedded: true`, `base` — публичный префикс прокси панели без
   хвостового `/`, например `/api/v2/addons/synth-media/ui`, `hostVersion?` — версия Synth
   (если мета инстанса уже загружена, без нового запроса), `theme`, `locale`, `device`,
   `projectId?`, `sessionId?`, `token?` — панельный токен `synth_uipt_…` для запросов
   sandboxed-iframe к прокси); `sendContext()` — повторный `synth:context` в уже открытый
   iframe (продление токена: UI продлевает его до `expiresAt`, новый `synth:context`
   уходит по `sendContext()`); `synth:theme` — смена темы вживую; `synth:navigate`
   (`session|file|tab|project`), `synth:toast` (`text`, уровень в поле `level`),
   `synth:resize`, `synth:openExternal` (только http(s)). Проверка на приёме:
   `event.source === iframe.contentWindow` **обязателен**, а `event.origin` принимается
   `'null'` (sandboxed iframe, opaque origin) либо origin Synth (не-sandboxed контекст и
   тесты); `targetOrigin` — `'*'` (opaque origin в `targetOrigin` задать нельзя, граница —
   `sandbox` iframe и проверка `event.source`).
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
8. **Границы доверия.** Панель встраивается в рабочую область iframe'ом в `sandbox`
   **без** `allow-same-origin` (`allow-scripts allow-forms allow-popups allow-modals
   allow-downloads`): у панели **opaque origin** `'null'` — она не видит DOM Synth, не
   читает cookie сессии и не ходит в API Synth от имени пользователя. `clipboard-read`
   убран из `allow` (остаются `clipboard-write` и `fullscreen`). Доступ к прокси UI-панели
   (`/api/v2/addons/:name/ui/*`) sandboxed-iframe получает не по cookie, а по
   **короткоживущему capability-токену панели** (`POST /api/v2/addons/:name/ui-session`,
   `synth_uipt_…`, TTL 3600 с, in-memory; привязан к паку из пути и пользователю; выдаётся
   по cookie-сессии; прокси принимает его как `Authorization: Bearer` с CORS только для
   `Origin: null` и без `Access-Control-Allow-Credentials`, а для `GET`/`HEAD`-подзапросов
   и навигаций — той же панельной cookie `synth_addon_ui`, `HttpOnly; Secure; SameSite=None;
   Partitioned`, с `Path` строго на прокси пака и TTL токена). Токен ходит мостом
   (`synth:context.token`) и продлевается до истечения (`sendContext()`); при этом
   `targetOrigin: '*'` (opaque origin не задаётся), а граница на приёме сообщений —
   обязательный `event.source === iframe.contentWindow` плюс сам `sandbox`.
   **CSRF-модель панельной cookie.** `SameSite=None` нужен, чтобы cookie уходила в
   подзапросах sandboxed-iframe (opaque origin — «кросс-сайт» для браузера), поэтому
   одного `SameSite` мало. Защита двухслойная: (1) `Partitioned` (CHIPS) — кука привязана
   к top-level site Synth, сторонний сайт своей партиции не имеет и в его запросе cookie не
   получит (закрывает blind CSRF через обычную страницу); (2) cookie-аутентификация прокси
   принимается только **без `Origin` или с `Origin: null`** (подзапросы и навигации iframe
   `Origin` не шлют, fetch из opaque-origin шлёт `Origin: null`), а при явном чужом `Origin`
   cookie не аутентифицирует — запрос уходит в штатный `guard` (401); тот же фильтр стоит в
   отложенном гейте приложения (`isAddonUiDeferredAuthRequest`). Мутации cookie не принимают
   вовсе (только `Authorization: Bearer synth_uipt_…` или cookie-сессия). Остаточный риск —
   **blind CSRF при state-changing `GET` в аддоне**: собственная страница Synth-аддона
   (Origin этой же панели — то есть сам одобренный аддон) может инициировать `GET` к своему
   прокси с валидной cookie; но это тот же субъект, что уже имеет панельный токен и
   `X-Synth-User` (доверие «пакет одобрен ADMIN»), а сторонний сайт такую cookie не получит
   (CHIPS). Риск принят: он не расширяет возможности одобренного кода, а `GET`-мутации
   панельного API аддон волен запретить сам; ужесточение (только `POST` для мутаций)
   оставлено на контракт аддонов.
   Остаточный риск — доверие «пакет установлен и одобрен ADMIN»: одобренный код аддона
   видит то, что ему отдал прокси (свой UI, `X-Synth-User`/`X-Synth-Roles`, свой токен
   пака) и может обращаться к API Synth с **панельным токеном** (он даёт тот же уровень
   доступа к прокси этого пака, что и cookie пользователя, но живёт 1 час и не даёт
   остальных прав cookie). В managed реестр паков (`GET /api/v2/packs`) ADMIN-only ⇒
   в v1 панели открываются из «Аддоны» (ADMIN), прокси при этом доступен любому
   аутентифицированному; service-key с `allowedProjects` — fail-closed. CSP Synth
   (`frame-ancestors 'self'`) sandboxed-iframe с same-origin URL разрешает — не меняется.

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
- Панель живёт в `sandbox` без `allow-same-origin` (opaque origin) и ходит в прокси по
  короткоживущему панельному токену (`POST /api/v2/addons/:name/ui-session`); аддоны,
  написанные под прежний same-origin-контракт (без панельного токена), до обновления не
  смогут обращаться к API через прокси (см. [docs/UPGRADE.md](../UPGRADE.md) §0.14.12).
- Кэш проверки доступности (`lib/addonAvailabilityCache.ts`) и keep-alive вкладок
  `addon-panel` (`CenterPanel`) убирают мерцание «Проверка доступности аддона…» и
  перезагрузку iframe при переключении вкладок/секций.
- Аудит открытий панелей не ведётся; в журнале egress — scope `addons` (`actor`, `host`,
  без `projectId`/`sessionId`).
- **Отложено:** плавающие окна, WebSocket-прокси, capability-система моста.

## Статус в коде

- `shared`: `types/pack.ts` + `types/pack-ui.ts` (`provides.ui`: `basePath`, `singleTab`
  (дефолт `false`), `panels`; `normalizePackUi`), `types/addon-bridge.ts` (мост:
  `synth:context` — `host`, `embedded`, `base`, `hostVersion?`, `token?`), `types/egress.ts` (scope `addons`).
- `core`: `server/routes/addon-ui.ts` (прокси, `mountAddonUiRoutes`; `GET /addons/ui-catalog` —
  `singleTab` в `AddonUiCatalogPack`; `POST /:name/ui-session`; `proxyGuard` — cookie **или**
  панельный токен (cookie — только без `Origin` или с `Origin: null`); HTML-документ прокси —
  `Cache-Control: no-cache`, если upstream не дал `no-store`/`private`; проекция service-key на прокси и `ui-session`; строгий
  `rewriteAddonLocation` → 502; нормализация остатка пути до неподвижной точки),
  `server/routes/addon-ui-tokens.ts` (in-memory `Map` панельных токенов `synth_uipt_…`,
  TTL 3600 с, привязка к паку/пользователю, предел 5000 записей),
  `server/routes/addon-ui-headers.ts` (санитизация форвард-заголовков `X-Synth-*`),
  `server/routes/addon-ui-cors.ts` (CORS только для `Origin: null` на путях прокси,
  `isAddonUiDeferredAuthRequest` — в т.ч. панельная cookie на `GET`/`HEAD`,
  `createAddonUiAwareCors`), `pack-dto.ts`/`packs.ts` (DTO
  пака с `ui.singleTab`, `PUT /:name/ui-base-url`, `uiBaseUrl` и `secretValues` в установке —
  ADMIN), `pack-manifest.ts`, `engine/net/egress-guard.ts` (`stopOnRedirect`);
  `storage/ports/pack-repository.ts` (`uiBaseUrl`); `engine/net` — политика `egress.tools`.
  `backend`: монтирование `/api/v2/addons` (requireAuth), отложенный гейт
  (`isAddonUiDeferredAuthRequest`), CORS приложения (`createAddonUiAwareCors`), перепись
  доступа.
- `storage-postgres`: миграция `067-pack-ui-base-url` (`ui_base_url`).
- `ui`: `components/addon/AddonPanelTab.tsx` (iframe — `sandbox="allow-scripts allow-forms
  allow-popups allow-modals allow-downloads"`, `allow="clipboard-write; fullscreen"`;
  `embed=1`, «Открыть в новой вкладке» — без `embed` (`externalUrl`); `base` и `hostVersion` в
  `synth:context`; `token` из `POST /addons/:name/ui-session` и продление до `expiresAt`
  через `sendContext()`; кэш результата проверки `lib/addonAvailabilityCache.ts` — TTL 5 мин,
  инвалидация по каталогу; пересчёт URL при смене `addonPanelId` у `singleTab`),
  `lib/addonBridge.ts` (`buildAddonPanelUrl` c `embed?: boolean`, `scopeAddonContext` с
  `base`/`hostVersion`/`token`, `sendContext()`, `targetOrigin: '*'`, приём `origin === 'null'`
  при обязательном `event.source`), `lib/addonAvailabilityCache.ts`
  (`isAddonCheckReady`/`markAddonCheckReady`/`markAddonCheckFailed`/`syncAddonCheckCatalog`),
  `components/layout/centerTabTypes.tsx` (`keepAlive: true` у `addon-panel`),
  `components/layout/CenterPanel.tsx` (keep-alive вкладок секции: неактивные `addon-panel`
  остаются в DOM под `hidden`), `lib/addonTabs.ts` (`addonTabId`,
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
- тесты: `core/src/server/routes/addon-ui.test.ts` (`singleTab` в каталоге; строгий
  `Location` → 502, traversal до неподвижной точки, проекция service-key), `addon-ui-panel.test.ts`
  (панельный токен: выдача/проверка/продление, 401 при чужом/битом токене),
  `addon-ui-tokens.test.ts` (TTL, привязка к паку, вытеснение), `addon-ui-cors.test.ts`
  (preflight `Origin: null` без credentials, `Vary: Origin`, отложенный гейт),
  `packs-ui.test.ts` (`singleTab` в DTO), `core/src/server/service-projection-census.test.ts`
  (прокси и `ui-session` в переписи), `backend/src/app/route-access-census.test.ts`,
  `shared/src/types/addon-bridge.test.ts` (`token?`), `ui/src/lib/addonBridge.test.ts`
  (`targetOrigin: '*'`, `origin: 'null'`, `sendContext`), `lib/addonAvailabilityCache.test.ts`
  (TTL/инвалидация по каталогу), `lib/addonTabs.test.ts` (`singleTab`, свёртка),
  `components/addon/AddonPanelTab.test.tsx` (sandbox/`allow`, hosted-URL, `hostVersion`,
  пересчёт URL, панельный токен и продление), `components/layout/CenterPanel.test.tsx`
  (keep-alive `addon-panel`), `components/settings/AddonPackUiSection.test.tsx`,
  `components/layout/PanelRail.test.tsx`, `stores/packsStore.test.ts`.

## История

- 2026-12-17 — PROP-165 создано по итогам обсуждения владельца (решения 1–14).
- 2026-12-28 — этапы 1–4 реализованы (0.14.12), аддоны подключены на test; PROP-165 → ADR-165.
- 2026-12-28 — разделение: рабочая область (две секции, мобильный пейджер) вынесена в ADR-166; здесь — только UI-панели аддонов.
- 2026-12-29 — `provides.ui.singleTab`: одна кнопка на рейке и одна вкладка `addon-<pack>`, панели — разделы внутри неё; глубинная ссылка (`navigate: true`) меняет раздел; свёртка сохранённых вкладок `addon-<pack>-<panel>` → `addon-<pack>`; `singleTab` в `GET /api/v2/addons/ui-catalog` и DTO `/packs`; включён в `synth-media`/`synth-slides`.
- 2026-12-29 — мост v1 аддитивно: `synth:context` получил `host: 'synth'`, `embedded: true`, `base`, `hostVersion?`; три состояния аддона (`standalone`/`hosted`/`embedded`), `embed=1` — только подсказка, встроенность — по полученному контексту; «Открыть в новой вкладке» — без `embed=1`; контракт в `synth-addon-template` (`docs/contract.md` §4.2, + EN).
- 2026-12-29 — `synth-slides` (опечатки моста, светлая палитра и живое переключение темы, `data-synth-host`/`data-synth-embedded`, HUD и печать) и `synth-media` (окружение по handshake, `EmbeddedAccessDenied`, тема/тост только в своих режимах, pre-paint с прокси-путём).
- 2026-12-30 — аудит 0.14.12, находки F1–F4 (закрыты в рабочем дереве релиза):
  - **F1** — прокси UI-панели применяет проекцию service-key `checkServiceProjectProjection`
    (fail-closed, как каталог): `403 PROJECT_FORBIDDEN` для ключа с непустым `allowedProjects`;
    прокси и `ui-session` добавлены в перепись `service-projection-census`.
  - **F3** — строгий `Location` (`rewriteAddonLocation` → `null` → `502 ADDON_UI_UNAVAILABLE`
    вместо отдачи чужого редиректа); нормализация остатка пути — до неподвижной точки
    (8 итераций, 4096 байт).
  - **F4** (решение владельца) — iframe панели в `sandbox` **без** `allow-same-origin`
    (opaque origin `'null'`); новый `POST /api/v2/addons/:name/ui-session` — capability-токен
    панели (`synth_uipt_…`, TTL 3600 с, привязка к паку и пользователю, in-memory
    `addon-ui-tokens.ts`); прокси принимает `Authorization: Bearer <панельный токен>` или
    cookie; CORS только для `Origin: null` (`OPTIONS` до guard, без
    `Access-Control-Allow-Credentials`, `Access-Control-Allow-Origin: null`, `Vary: Origin`,
    expose-headers; глобальный CORS приложения пути прокси не трогает, гейт отложен только
    на путях прокси); мост: `synth:context.token?`, `sendContext()`, `targetOrigin: '*'`,
    приём `event.origin === 'null'` при обязательном `event.source === iframe.contentWindow`;
    `clipboard-read` убран из `allow`.
  - **Баг UI (репорт владельца)** — мерцание «Проверка доступности аддона…» и пропадание
    содержимого при переключении вкладок/секций: кэш результата проверки
    (`lib/addonAvailabilityCache.ts`, TTL 5 мин, инвалидация по каталогу) + keep-alive
    неактивных вкладок `addon-panel` в секции (`CenterPanel`, `centerTabTypes.keepAlive`).
- 2026-12-30 — контракт аддона обновлён под opaque origin (`synth-addon-template`
  `docs/contract.md` §4.2, + EN): панель запрашивает прокси с панельным токеном
  (`Authorization: Bearer synth_uipt_…`, `credentials: 'omit'`), получает его из
  `synth:context.token`; `synth-slides`/`synth-media` переведены на этот контракт.
- 2026-12-31 — аудит 0.14.12, находки MEDIUM-1/LOW-2 (закрыты в рабочем дереве релиза):
  панельная cookie `synth_addon_ui` получила `Partitioned` (CHIPS) и принимается только без
  `Origin` или с `Origin: null` (явный чужой `Origin` → cookie не аутентифицирует → штатный
  `guard` → 401; тот же фильтр в `isAddonUiDeferredAuthRequest`); HTML-документ прокси получает
  `Cache-Control: no-cache` только если upstream не прислал `no-store`/`private`
  (`text/html` и `application/xhtml+xml`).
