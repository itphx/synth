# PROP-165: Рабочая область — две колонки вкладок и UI-панели аддонов

> **Статус:** 🧩 Предложение
> **Решение до:** 2027-01-31
> **Дата:** 2026-12-17
> **Источник:** обсуждение владельца 2026-12-17 (исследование side-панелей openchamber и deepseek-harness)
> **Связано:** [ADR-019](./adr-019-react-spa.md), [ADR-024](./adr-024-eventhub-transport.md), [ADR-044](./adr-044-mobile-adaptive-ui-pwa.md), [ADR-086](./adr-086-extensibility-plugins-editions.md), [ADR-090](./adr-090-extension-api.md), [ADR-100](./adr-100-extension-packs-pipelines.md), [ADR-132](./adr-132-ui-terminal.md), [ADR-099](./adr-099-egress-tls-trust.md), [ADR-164](./adr-164-pack-mcp-secrets.md), [ADR-140](./adr-140-project-access-sharing.md), [ADR-162](./adr-162-project-event-channel.md), [ADR-094](./adr-094-observability-metrics.md), [ADR-095](./adr-095-god-object-decomposition.md), [ADR-106](./adr-106-authority-layer.md), [ADR-151](./adr-151-vault-secrets-layer.md), [ADR-153](./adr-153-secret-references.md), [ADR-154](./adr-154-archive-favorites-completed.md), [PROP-110](./prop-110-portal-platform.md).

## Контекст

**Что есть в Synth.** Центр — вкладки (`centerTabs` + `activeCenterTabId` в `useUIStore`, persist в localStorage): `chat`, `file-viewer`, `file-editor`, `commit-detail`, `git-diff`, `pipeline`, `pipeline-run`, `terminal`, `process-log`; одна колонка, тип зашит в `switch` (`CenterPanel`) и `TAB_ICONS` (`CenterTabs`). Правая панель — 9 фиксированных вкладок (сессия, проект, контекст, статистика, память, ссылки, автоматизация, процессы, секреты), законченная сущность. Левая панель — проекты, файлы, git, пайплайны. Терминал — PTY на точке исполнения, `/terminals/*`, привязка к сессии (cwd = worktree) ([ADR-132](./adr-132-ui-terminal.md)). Аддоны — `synth.pack` `kind: addon` (synth-media, synth-slides), реестр `/api/v2/packs`, событие `packs.updated`; UI-слота в Extension API v1 нет.

**Что в референсах.** openchamber: правая рейка «поверхностей» (context, git, pr, editor, terminal, browser, chat-сессия, workflows, subagents…) + панели расширений — sandbox-iframe с postMessage-мостом (`connectHost`) и capabilities, одобряемыми при установке. deepseek-harness: docking-набор (`ui-dockkit`: дерево сплитов, до двух док-панелей, плавающие панели, fullscreen, раскладка per-session) + реестр типов вкладок (`ctx.sidebarRightTabs.register`) с адресами ресурсов и resolver'ом; встроенные вкладки files, documentpreview, terminal, browser, plan-review, changes-review, side-chat.

**Решения владельца (2026-12-17).**

| № | Решение |
|---|---|
| 1 | Правую панель **не трогаем**; расширяем центр: новые типы вкладок + две колонки |
| 2 | **Две колонки**; плавающие окна — заложить в архитектуру, не реализовывать |
| 3 | **Глобальный набор** вкладок + привязка вкладки к своей сущности (сессия, файл, терминал, пайплайн, панель аддона) |
| 4 | Системные вкладки правой панели — без изменений |
| 5 | Терминал: **новый + привязка** существующего |
| 6 | Параллельная сессия — **полноценный чат** |
| 7 | Файл — **просмотр и редактор** |
| 8 | **Git остаётся** в левой панели (`git-diff` в центре — как есть) |
| 9 | Центр-вкладки остаются как есть |
| 10 | `uiBaseUrl` аддона — в записи пака; правки аддонов под base-path и embedded-режим — часть работы |
| 11 | Встраивание аддонов — **сразу прокси** через origin Synth |
| 12 | Мост postMessage — **сразу в v1** |
| 13 | Состав панелей аддонов — на усмотрение лидера |
| 14 | Мобильный: кнопки быстрого переключения колонок + свайп влево/вправо; свайп — между колонками; вторая колонка разрешена и на планшете |

## Решение

### 1. Рабочая область: две колонки

**Модель состояния** (`useUIStore`, persist):

```ts
centerTabs: CenterTab[]                                   // глобальный набор, как сейчас
centerPanes: Array<{ id: string; tabIds: string[]; activeTabId: string | null }>  // 1 или 2
activePaneId: string
```

- Вкладка глобальна (один id, один экземпляр) и принадлежит ровно одной колонке. Открытие уже открытой вкладки — фокус на неё (и переключение колонки, если она в другой).
- Миграция persisted-состояния: старые `centerTabs` + `activeCenterTabId` → одна колонка; ничего не теряется.
- Закрытие второй колонки переносит её вкладки в первую (порядок сохраняется), активной становится вкладка закрытой колонки. Пустая колонка не живёт.
- Привязка — в `CenterTab.data` (уже есть `sessionId`, `filePath`, `projectId`, `terminalId`, `pipelineId`, `runId`, `repoPath`…), добавляется `addonPanel: { pack, panelId }`. Вкладка «параллельная сессия» — `chat` с `sessionId`; при удалении сессии вкладка закрывается (как сейчас).
- **Плавающие окна** — в модель закладывается `host: 'docked' | 'float'` + `rect` у панели, в v1 не реализуется. Примеры на будущее: терминал поверх чата, просмотр файла/диффа, параллельная сессия на втором мониторе, лог прогона пайплайна, экран докладчика synth-slides, заметки/план.

**UX.** Вторая колонка появляется: кнопкой «Разделить» в таб-стрипе; контекстным меню вкладки «Открыть в соседней колонке»; перетаскиванием вкладки на правый край; действиями из дерева сессий («Открыть сессию в соседней колонке») и из дерева файлов («Открыть файл в соседней колонке»). Каждая колонка — свой `CenterTabs` + `CenterPanel` (компоненты параметризуются `paneId`; dnd-сортировка уже есть — добавляется перенос между колонками). Ширина 50/50 по умолчанию, перетаскиваемый разделитель (`ResizeHandle`), минимум ~320 px на колонку; если места меньше — «Разделить» недоступна с подсказкой. Вторая колонка разрешена на десктопе и планшете (≥769 px).

**Реестр типов вкладок центра.** Вместо `switch` в `CenterPanel` и `TAB_ICONS` в `CenterTabs` — внутренний реестр `CENTER_TAB_TYPES` (id, icon, title, scope, render), чтобы `addon-panel` и будущие типы добавлялись без правки switch. Публичным API не становится.

**Встроенные типы v1:** `chat` (параллельная сессия — полноценный чат: лента + композер; дочерние сессии по-прежнему read-only), `file-viewer`, `file-editor`, `terminal` (новый + привязка существующего по `terminalId`; новый из сессии получает cwd = worktree), `pipeline`, `pipeline-run`, `git-diff`, `commit-detail`, `process-log`. Git-дерево остаётся в левой панели.

### 2. Мобильный

На телефоне показывается одна колонка, вторая — «страница» горизонтального пейджера. Сверху — компактный переключатель: две «пилюли» (иконка + заголовок активной вкладки каждой колонки), нажатие переключает колонку. Свайп влево/вправо по содержимому переключает колонки (порог ~60 px, pointer events, анимация сдвига; не срабатывает, если жест начат на горизонтально прокручиваемом элементе). Внутри колонки — обычный таб-стрип с горизонтальной прокруткой. Если вторая колонка не открыта — переключателя и свайпа нет.

### 3. UI-панели аддонов

**Манифест.** Аддитивно в `synth.pack` → `provides.ui.panels[]` (для `kind: addon` и `kind: pack`):

```json
"ui": {
  "basePath": "/ui",
  "panels": [
    { "id": "drafts",    "title": "Черновики", "icon": "newspaper",    "path": "/#/drafts", "scope": "project" },
    { "id": "presenter", "title": "Показ",     "icon": "presentation", "path": "/present",  "scope": "global" }
  ]
}
```

`id` — kebab-case, уникален в паке; `title` — подпись вкладки; `icon` — имя из реестра иконок Synth (или SVG-путь внутри пака); `path` — путь внутри UI аддона; `scope` — `global | project | session` (какие параметры контекста передавать). Валидация — в `packProvidesSchema` + `normalizePackProvides`; DTO пака отдаёт `ui.panels`; событие `packs.updated` уже есть (инвариант 27).

**`uiBaseUrl`** (адрес стенда аддона) — не в манифесте (у dev/test/prod разные хосты): поле в записи пака, задаётся при установке / в «Аддоны → <пак> → адрес UI» (ADMIN), в K8s — параметр инсталлятора/чарта (`--ui-base-url`).

**Прокси через origin Synth.** Маршрут `/api/v2/addons/:name/ui/*` — под `/api/` (nginx уже проксирует `/api/` в backend, статика UI не перехватывает; аутентификация — `requireAuth`, cookie сессии). Проверка: пак установлен и одобрен, `ui.panels` непуст, `uiBaseUrl` задан — иначе 404. Форвард через `egressFetch` ([ADR-099](./adr-099-egress-tls-trust.md)): метод, путь, query, тело (стрим), таймаут. Заголовки запроса: убрать `Cookie`, `Authorization`, `Origin`, `Referer`, `Host`; добавить `X-Synth-Proxy: 1`, `X-Synth-User`, `X-Synth-Roles`, `X-Synth-Theme` (тема — подсказка из query) + сервисный токен пака (vault-секрет, например `pack:<name>:uiToken`); `projectId`/`sessionId` — query-параметры iframe и мост `synth:context`, не заголовки (непроверяемый контекст). Ответ: стрим тела; снять `X-Frame-Options` и `frame-ancestors` аддона; `Set-Cookie` вырезать (или переписать `Path` на префикс); `Location` переписать на префикс. SSE — обычный стрим ответа; WebSocket — отдельная задача (если понадобится).

**Контракт аддона (embedded-режим).** UI работает под произвольным base path (все URL — от base: в synth-media — константа API base, в synth-slides — плейсхолдер `{{BASE}}` в шаблонах); принимает `X-Synth-Proxy: 1` + `X-Synth-*` + токен и не показывает свой логин; не ставит cookie (или ставит с path префикса); не запрещает фрейминг.

**Безопасность.** SSRF — только зарегистрированный `uiBaseUrl` (allowlist), нормализация пути (запрет `..`), никаких секретов Synth в форвард, аудит открытий — по желанию. CSP Synth (`default-src 'self'`, `frame-ancestors 'self'`) same-origin iframe разрешает — не меняется. Iframe same-origin с Synth → код аддона имеет доступ к origin Synth (DOM, API с cookie пользователя); уровень доверия — «установлен и одобрен ADMIN», как у плагинов (которые работают в процессе ядра). Фиксируется в ADR; при желании позже — sandbox без `allow-same-origin` + токен-хендофф (тогда мост обязателен).

**Состав панелей (на усмотрение лидера):** synth-media — «Черновики», «Идеи», «Публикации»; synth-slides — «Каталог», «Показ», «Комнаты».

### 4. Мост postMessage (в v1)

Протокол обмена сообщениями между окном Synth и iframe аддона (`window.postMessage`), версия 1:

| Сообщение | Направление | Содержимое |
|---|---|---|
| `synth:hello` | iframe → parent | `{ protocol: 1 }` — готов |
| `synth:context` | parent → iframe | `{ theme, locale, device, projectId?, sessionId? }` |
| `synth:theme` | parent → iframe | `{ theme }` — смена темы вживую |
| `synth:navigate` | iframe → parent | `{ kind: 'session' \| 'file' \| 'tab' \| 'project', id?, path? }` |
| `synth:toast` | iframe → parent | `{ text, type }` |
| `synth:resize` | iframe → parent | `{ height }` |
| `synth:openExternal` | iframe → parent | `{ url }` — только http(s) |

Проверка: `event.source === iframe.contentWindow`, `event.origin === window.location.origin` (при прокси origin совпадает с Synth — поэтому обязательна проверка `source`), версия протокола, Zod-схемы в `shared`. Capability-системы в v1 нет: набор действий фиксированный и безопасный (навигация внутри Synth, тост, тема). Аддон может мост не использовать — работает на URL-параметрах (`?embed=1&theme=…&projectId=…&sessionId=…`). Если позже iframe изолируется (opaque origin) — мост становится обязательным, протокол тот же.

### 5. Этапы

| Этап | Содержание | Критерий |
|---|---|---|
| 1 | Две колонки: модель состояния + миграция, `CenterTabs`/`CenterPanel` по `paneId`, реестр типов, «Разделить»/меню/drag, мобильный пейджер (пилюли + свайп) | две вкладки видны рядом; состояние переживает reload; на телефоне — переключение кнопками и свайпом |
| 2 | Точки «Открыть в соседней колонке» (дерево сессий, дерево файлов, вкладки), терминал «новый + привязка» | сессия/файл/терминал открываются во второй колонке |
| 3 | Аддоны: `provides.ui.panels` + `uiBaseUrl` + прокси `/api/v2/addons/:name/ui/*` + вкладка `addon-panel` + мост postMessage | панель synth-media/synth-slides открывается в колонке, контекст и тема доходят |
| 4 | Правки аддонов: base-path + embedded-режим (synth-media, synth-slides) | обе панели работают под прокси без своего логина |
| 5 | Позже: плавающие окна, WS-прокси, capability-система моста | — |

## Альтернативы

| Вариант | Почему нет |
|---|---|
| Расширять правую панель | Отклонено владельцем: правая панель — законченная сущность со своим функционалом |
| Docking-движок как в deepseek-harness (сплиты, плавающие, per-session раскладка) | Избыточно для v1; две колонки + глобальный набор закрывают задачу |
| iframe на origin аддона (same-site) | Cookie/SSO, `X-Frame-Options`/CSP аддона, отдельные origin'ы в K8s |
| Отдельный origin на аддон | Чище по изоляции, но DNS/ingress и cross-origin iframe; не v1 |
| Прокси с переписыванием HTML/JS | Хрупко; вместо этого base-path в аддоне |
| Мост с capability-системой как в openchamber | В v1 не нужен: набор действий фиксированный и безопасный |

## Открытые вопросы

1. Точный состав панелей synth-media и synth-slides (на усмотрение лидера — см. §3).
2. Формат `icon`: имя из реестра иконок Synth или SVG-путь внутри пака (рекомендация: оба, как в openchamber).
3. Поведение при недоступном аддоне: карточка ошибки + «открыть в новой вкладке» (рекомендация) — подтвердить.
4. Аудит открытий панелей аддонов — нужен ли (рекомендация: писать в журнал аудита действий, как установка/одобрение пака).

## История

- 2026-12-17 — создано по итогам обсуждения (решения владельца 2026-12-17).
- 2026-12-28 — §3: `projectId`/`sessionId` не форвардятся заголовками (`X-Synth-Project`/`X-Synth-Session` убраны — непроверяемый контекст); остаются `X-Synth-Proxy/User/Roles/Theme` + токен пака; контекст — query iframe и мост `synth:context` (по повторному аудиту этапа 3).
