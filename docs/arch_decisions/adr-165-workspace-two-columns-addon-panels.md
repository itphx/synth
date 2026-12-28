# ADR-165: Рабочая область — две колонки вкладок и UI-панели аддонов

> **Статус:** ✅ Реализовано
> **Дата:** 2026-12-28
> **Источник:** PROP-165 (принят 2026-12-28; файл удалён после принятия).
> **Связано:** [ADR-019](./adr-019-react-spa.md), [ADR-024](./adr-024-eventhub-transport.md), [ADR-044](./adr-044-mobile-adaptive-ui-pwa.md), [ADR-086](./adr-086-extensibility-plugins-editions.md), [ADR-090](./adr-090-extension-api.md), [ADR-094](./adr-094-observability-metrics.md), [ADR-095](./adr-095-god-object-decomposition.md), [ADR-099](./adr-099-egress-tls-trust.md), [ADR-100](./adr-100-extension-packs-pipelines.md), [ADR-106](./adr-106-authority-layer.md), [ADR-132](./adr-132-ui-terminal.md), [ADR-140](./adr-140-project-access-sharing.md), [ADR-151](./adr-151-vault-secrets-layer.md), [ADR-153](./adr-153-secret-references.md), [ADR-154](./adr-154-archive-favorites-completed.md), [ADR-162](./adr-162-project-event-channel.md), [ADR-164](./adr-164-pack-mcp-secrets.md).
> Спецификации: [docs/API_V2.md](../API_V2.md) §5.33/§5.49, [docs/ui/features.md](../ui/features.md), `packages/ui/AGENTS.md`.

## Контекст

Центр — одна колонка вкладок (`centerTabs` + `activeCenterTabId` в `useUIStore`, persist в localStorage),
тип вкладки зашит в `switch` (`CenterPanel`) и `TAB_ICONS` (`CenterTabs`). Правая панель — законченная
сущность из 9 фиксированных вкладок (её не трогаем). У аддонов (`synth.pack` `kind: addon`) UI-слота в
Extension API нет. Референсы (openchamber — sandbox-iframe с postMessage-мостом; deepseek-harness —
dock-панели и реестр типов вкладок) показывают два независимых направления: колонки в центре и
UI-панели аддонов; docking-движок со сплитами и плавающими окнами избыточен для v1.

## Решение

1. **Две колонки вкладок в центре** (1–2). Модель `useUIStore` (persist): глобальный `centerTabs` +
   `centerPanes: { id, tabIds, activeTabId }[]` + `activePaneId` + `centerPaneRatio`; `activeCenterTabId`
   остаётся производной (активная вкладка активной колонки) — потребители не ломаются. Вкладка глобальна
   и принадлежит ровно одной колонке; закрытие второй колонки переносит вкладки в первую; пустая колонка
   не живёт; persisted-состояние без `centerPanes` мигрирует в одну колонку (`normalizeCenterPanes`).
   Каркас — `CenterWorkspace` (`ResizeHandle`, минимум ~320 px на колонку, 50/50 по умолчанию,
   вторая колонка разрешена при ≥769 px), `CenterTabs`/`CenterPanel` параметризуются `paneId`. Вместо
   `switch`/`TAB_ICONS` — внутренний реестр `CENTER_TAB_TYPES` (id, icon, render); публичным API не
   является. Типы v1: `chat` (параллельная сессия — полноценный чат; дочерние read-only), `file-viewer`,
   `file-editor`, `terminal` (новый + привязка существующего), `pipeline`, `pipeline-run`, `git-diff`,
   `commit-detail`, `process-log`, `addon-panel`. Git-дерево остаётся в левой панели. Перенос вкладки —
   drag между колонками, меню вкладки (`CursorMenu`), деревья сессий/файлов («Переместить в колонку
   слева/справа»). **Плавающие окна** заложены в модель (`host: 'docked' | 'float'`), в v1 не
   реализуются.
2. **Мобильный:** одна колонка; сверху «пилюли» переключения колонок, свайп влево/вправо по содержимому
   (порог ~60 px, pointer events, не срабатывает на горизонтально прокручиваемом элементе); вторая
   колонка разрешена и на планшете.
3. **UI-панели аддонов.** В `synth.pack` → `provides.ui = { basePath, panels: [{ id, title, icon?, path,
   scope: 'global'|'project'|'session' }] }` (строгая схема, id уникален); DTO пака отдаёт `ui` (если
   панели есть) и `uiBaseUrl`. **`uiBaseUrl`** (адрес стенда аддона) — поле записи пака, не манифест;
   задаётся только ADMIN: `PUT /api/v2/packs/:name/ui-base-url` (`uiGuard` = `approveGuard`), в теле
   установки `POST /packs` поле тоже допускается только ADMIN (scoped-кредит → 403). Человекочитаемая
   ссылка на панель: вкладка `addon-panel` (`data: { addonPack, addonPanelId }`), открывается из
   админ-раздела «Аддоны» → «Панели UI» → «Открыть в колонке».
4. **Прокси через origin Synth** — `/api/v2/addons/:name/ui/*` (`requireAuth`, любой аутентифицированный):
   fail-closed 404, если пак не active / `ui.panels` пуст / `uiBaseUrl` не задан; цель — только
   `uiBaseUrl` + `basePath` + остаток пути (нормализация, запрет `..`/`%2e%2e`/`\\`/`//` → 400); форвард
   через `fetchWithEgressGuard` с политикой `egress.tools`, `stopOnRedirect: true` (редиректы не
   следятся сервером; `Location` переписывается на префикс прокси) и пиннингом адреса соединения;
   запрещённый политикой хост → 403 `ADDON_UI_EGRESS_BLOCKED`, журнал egress — scope `addons`.
   Заголовки запроса: убрать `Cookie/Authorization/Origin/Referer/Host`; добавить `X-Synth-Proxy: 1`,
   `X-Synth-User`, `X-Synth-Roles`, `X-Synth-Theme`, `X-Synth-Base` (`/api/v2/addons/<name>/ui`) и
   `Authorization: Bearer` — vault-секрет `pack-<slug>-<hash>-uiToken`. `projectId`/`sessionId` — только
   query-параметры iframe и мост `synth:context` (неподтверждаемый контекст — не заголовки и не журнал).
   Ответ: стрим тела (SSE — обычный стрим, WebSocket — отдельная задача), снять `X-Frame-Options` и
   `Set-Cookie`, вырезать `frame-ancestors` из всех политик CSP, `Location` — на префикс прокси.
5. **Мост postMessage v1** — контракт `packages/shared/src/types/addon-bridge.ts` (zod): `synth:hello`
   (iframe → parent, `{ protocol: 1 }`) → parent шлёт `synth:context` (`theme`, `locale`, `device`,
   `projectId?`, `sessionId?`); `synth:theme` — смена темы вживую; `synth:navigate` (`session|file|tab|
   project`), `synth:toast` (`text`, уровень в поле `level`), `synth:resize`, `synth:openExternal`
   (только http(s)). Проверка: `event.source === iframe.contentWindow` **и**
   `event.origin === window.location.origin`, `targetOrigin` — origin Synth.
6. **Контракт аддона (embedded-режим):** UI работает под произвольным base path (все URL — от base;
   synth-media — относительный base/API base, synth-slides — `{{BASE}}` из `X-Synth-Base`), принимает
   `X-Synth-Proxy` + `X-Synth-*` + токен и не показывает собственный логин, не ставит cookie, не
   запрещает фрейминг; proxy-auth (ADMIN/LEAD → editor, иначе reviewer/viewer).
7. **Границы доверия.** Iframe same-origin без `sandbox` ⇒ код аддона имеет доступ к origin Synth
   (DOM, API с cookie пользователя) — принятый риск при доверии «установлен и одобрен ADMIN» (как у
   плагинов в процессе ядра). CSP Synth (`frame-ancestors 'self'`) same-origin iframe разрешает — не
   меняется. В managed реестр паков (`GET /api/v2/packs`) ADMIN-only ⇒ в v1 панели открываются из
   «Аддоны» (ADMIN), прокси при этом доступен любому аутентифицированному.

## Альтернативы

| Вариант | Почему нет |
|---|---|
| Расширять правую панель | Отклонено владельцем: правая панель — законченная сущность |
| Docking-движок (сплиты, плавающие, per-session раскладка) | Избыточно для v1; две колонки + глобальный набор закрывают задачу |
| iframe на origin аддона | Cookie/SSO, `X-Frame-Options`/CSP аддона, отдельные origin'ы в K8s |
| Отдельный origin на аддон | Чище по изоляции, но DNS/ingress и cross-origin iframe; не v1 |
| Прокси с переписыванием HTML/JS | Хрупко; вместо этого base-path в аддоне |
| Мост с capability-системой (как openchamber) | В v1 не нужен: набор действий фиксированный и безопасный |

## Последствия

- Две колонки и `addon-panel` — в общем реестре типов вкладок; новые типы добавляются одной записью.
- Аддоны получили UI-панели без собственного origin: synth-media — «Черновики», «Идеи», «Публикации»;
  synth-slides — «Каталог», «Показ», «Комнаты».
- Локальный/приватный адрес аддона требует исключения в `egress.tools` (хосты `synth-media`,
  `synth-slides` на test добавлены в `exceptions`).
- Аудит открытий панелей не ведётся; в журнале egress — scope `addons` (`actor`, `host`, без
  `projectId`/`sessionId`).
- **Отложено (этап 5):** плавающие окна (`host: 'float'`), WebSocket-прокси, capability-система моста.

## Статус в коде

- `shared`: `types/pack.ts` + `types/pack-ui.ts` (`provides.ui`), `types/addon-bridge.ts` (мост),
  `types/egress.ts` (scope `addons`).
- `core`: `server/routes/addon-ui.ts` (прокси, `mountAddonUiRoutes`), `pack-dto.ts`/`packs.ts` (DTO,
  `PUT /:name/ui-base-url`, `uiBaseUrl` в установке — ADMIN), `pack-manifest.ts`,
  `engine/net/egress-guard.ts` (`stopOnRedirect`); `storage/ports/pack-repository.ts` (`uiBaseUrl`);
  `engine/net` — политика `egress.tools`. `backend`: монтирование `/api/v2/addons` (requireAuth),
  перепись доступа.
- `storage-postgres`: миграция `067-pack-ui-base-url` (`ui_base_url`).
- `ui`: `stores/centerTabs.ts`/`centerTabsActions.ts`, `components/layout/CenterWorkspace.tsx`,
  `CenterTabs.tsx`, `CenterPanel.tsx`, `centerTabTypes.tsx`, `components/ui/contextMenu.tsx` (`CursorMenu`),
  `components/terminal/TerminalAttachMenu.tsx`, `components/addon/AddonPanelTab.tsx`,
  `lib/addonBridge.ts`, `stores/packsStore.ts`/`hooks/usePacks.ts`,
  `components/settings/AddonPackUiSection.tsx`, i18n ru/en.
- аддоны: `synth-media` (0.2.6) и `synth-slides` (0.1.5) — `provides.ui`, base-path, embedded-режим,
  proxy-auth.
- тесты: `core/src/server/routes/addon-ui.test.ts`, `packs-ui.test.ts`,
  `core/src/server/service-projection-census.test.ts`, `backend/src/app/route-access-census.test.ts`,
  `ui/src/lib/addonBridge.test.ts`, `components/addon/AddonPanelTab.test.tsx`,
  `stores/packsStore.test.ts`, `components/layout/Center*.test.tsx`.

## История

- 2026-12-17 — PROP-165 создано по итогам обсуждения владельца (решения 1–14).
- 2026-12-28 — этапы 1–4 реализованы (0.14.12), аддоны подключены на test; PROP-165 → ADR-165.
