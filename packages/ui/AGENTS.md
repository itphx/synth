## Место и точка входа

- Вход — `src/main.tsx`: `I18nProvider` → `ThemeSystemProvider` → `App` (порядок провайдеров важен).
- `initializeLocale()` и `initDeviceClasses()` вызываются до `createRoot` (`src/main.tsx:10-11`); `initDeviceClasses()` вешает классы `device-*`/`pointer-coarse` на `<html>`.
- `App.tsx` собирает каркас: `Sidebar`/`MobileDrawer` + `LeftPanel`/`CenterPanel`/`RightPanel`, глобальные `SettingsModal`, `LogsModal`, `ConfirmDialog`, `ToastContainer`, `PwaUpdatePrompt`.
- Алиас `@/` → `src/` (vite/tsconfig/vitest). Dev-прокси `/api`, `/ws`, `/auth`, `/admin` → backend (`vite.config.ts:27-32`), порт 5002, backend по умолчанию `VITE_BACKEND_URL`/`:5000` (`:6-7`).
- Размер сборки держит бюджет `scripts/bundle-budget.json` (`pnpm bundle:budget`; обновление — `pnpm bundle:budget:update`): чанк без бюджета тяжелее 500 kB и рост больше +5% — ошибка, а `chunkSizeWarningLimit` в `vite.config.ts` поднят до известного долга и контролем не является.
- Роутера нет: экран определяется состоянием `useUIStore` (center-tabs + вкладки панелей), URL его не отражает — не вводить react-router и не кодировать экран в `pathname`.
- `DefaultsSync` (`App.tsx:96-143`) при инициализации авторизации подтягивает серверные preferences (`profileService`), масштаб UI и умолчания отображения чата (вид, плотность, масштаб области); личный выбор пользователя они не перекрывают — приоритет local > профиль > серверный дефолт > встроенный.
- `ResizeObserver` в `App.tsx:188-217` вешает `html.central-narrow` при ширине центральной колонки < 800px; на этот класс реагирует CSS (`styles/index.css:423+`). Логику не дублировать в компонентах — читать класс/`centralNarrow` из стора.
- UI-строки/события/ошибки приходят с backend тем же контрактом, что у core/backend — не изобретать свои форматы.
- **«Нет ответа» — не ошибка загрузки.** У `fetchJSON` (`lib/api/base.ts`) для `GET`/`HEAD` есть дефолтный дедлайн 15 с, и он обрывает запрос через `AbortController.abort()` без reason — браузер отдаёт `AbortError` с текстом `signal is aborted without reason`. Любой стор, который грузит данные панели, обязан: (1) классифицировать такую ошибку через `isNetworkError` (`lib/api/errors.ts`), а не показывать `err.message` в UI; (2) при уже загруженных данных — **не затирать** их и не рисовать «аварийную» плашку (следующий тик опроса перечитает), можно отметить мягкий признак (`stalledAt`); (3) при пустом состоянии — показать **понятный** i18n-текст (например `processes.loadTimeout`), технический текст браузера в UI не выводится никогда. Тяжёлым чтениям — **явный** `timeoutMs` на месте вызова (`lib/api/processes.ts`: `PROCESSES_READ_TIMEOUT_MS`/`PROCESS_LOG_TIMEOUT_MS`), а не надежда на общий дефолт. Опрос панели — **самопланирующийся `setTimeout` + single-flight**, а не `setInterval` (иначе тик короче дедлайна наслаивает запросы); при «нет ответа» — backoff (эталон: `stores/processesStore.ts`, `components/panels/ProcessesTab.tsx`).

## Тема и экран входа

Детали (cookie/localStorage, boot, экран входа, favicon) — [docs/ui/theme.md](../../docs/ui/theme.md).

## Карта src/

| Зона | Что там |
|---|---|
| `components/layout/` | Каркас и хром: `Sidebar`, `Header`, `CenterPanel`, `CenterTabs`, `MobileDrawer`, баннеры, `BackendConnection`, `AuthGate`-обвязка |
| `components/panels/` | Левые/правые панели и вкладки (`LeftPanel`, `RightPanel`, `*Tab`) |
| `components/chat/` | Чат: сообщения, стриминг, файловые вкладки, tool-рендер, саб-агенты |
| `components/terminal/` | Терминал: `TerminalView` (xterm.js, перезапуск/переименование), `TerminalSessionView` (вкладка-сессия с переключателем), поток вывода, быстрые клавиши, док «Спросить агента» |
| `components/settings/` + `components/admin/` | Настройки и админ-панели (провайдеры, модели, безопасность, routing, события) |
| `components/auth/` | `AuthGate`, логин (в т.ч. гибридный) |
| `components/ui/` | Примитивы: dialog, popover, select, tooltip, toggle, `SynthLogo`, `EntityIconPicker` (пикер иконки/цвета сущностей), `EntityEditDialog` (единое центральное окно редактирования проекта/сессии) |
| `components/icon/` | `Icon` + реестр `icons.ts` — единственная точка иконок |
| `components/{tree,projects,logviewer}/` | Деревья, проекты, просмотр логов |
| `components/ansi/` | `AnsiText` — рендер текста с ANSI-цветами (SGR → `<span>`; палитра `--ansi-*` в `styles/design-system.css`); разбор последовательностей — `lib/ansi.ts` |
| `stores/` | Zustand-сторы (см. «Соглашения») |
| `lib/api/` | HTTP-слой (`synthApi`, `client`) и транспорт (`transport`) |
| `lib/i18n/` | Провайдер, стор, словари, резолвер ключей |
| `lib/` | Утилиты, устройство, масштаб UI, форматирование, темы, `entityIcon` (резолвер иконки/цвета сущностей), `ansi` (разбор ANSI: SGR/OSC/`\r`/`\b`, `stripAnsiText`) |
| `hooks/`, `contexts/`, `styles/`, `types/` | Хуки, React-контексты, Tailwind + CSS-переменные, локальные типы |

Крупнейшая зона — `components/chat/`; её правки обычно тянут `stores/chatStore.ts` (≈800 строк), `transportStore` и i18n-резолвер.

## Точки расширения

Детали — [docs/ui/features.md](../../docs/ui/features.md) (раздел «Точки расширения»).

## Соглашения

Полные соглашения (примитивы/иконки, чат, панели, терминал, транспорт, стили, Zustand, API/i18n, роли, уведомления) — [docs/ui/conventions.md](../../docs/ui/conventions.md). Ключевое:

- **Мутация, видимая другому клиенту, публикует событие, а UI обязан его обработать** (инвариант 27); `fs.changed` обновляет дерево/редакторы/Git с debounce.
- **«Нет ответа» — не ошибка загрузки:** `isNetworkError` + не затирать данные + понятный i18n-текст; опрос — самопланирующийся `setTimeout` + single-flight.
- **Позиция прокрутки ленты — на сессию и по якорю** (`lib/chatScrollMemory.ts`, `lib/chatScrollRestore.ts`): пока идёт восстановление (`restoringRef`), `hooks/useStickToBottom.ts` не меняет `autoScroll`/кнопку и не пишет память; restore обрывается только реальным вводом (`wheel`/`touchstart`/`pointerdown`/клавиши прокрутки), а по завершении пишет итог (`syncScrollState(true)`). Детали — [docs/ui/conventions.md](../../docs/ui/conventions.md).
- **Счётчик `pending_approvals`:** отсутствие поля ≠ «ожиданий нет» — целиком заменяющие правки сохраняют прежний счётчик (`mergeSession`).
- **Элемент «в работе» (`starting`) — не строка панели очереди:** маркер `startingBySession` ставят живые события (`queue.state`, `stream.start` по найденной строке), он переживает сверку (`clearQueueRows`, не `clearQueueState`) и сбрасывается на терминале хода (`finishTurn`); `message.accepted` не заводит строку для реплики, уже показанной в ленте. Детали — [docs/ui/conventions.md](../../docs/ui/conventions.md).
- **Вопрос — док над композером; фоновые прогоны — вкладка «Процессы»; worktrees — «Проект» + селектор каталога; вложения из тулов — служебный `Notice`.**
- **Иконки и цвета — реестры `PROJECT_ICON_KEYS`/`PROJECT_COLOR_KEYS`** (`shared/types`): валидация на записи (400), нормализация при чтении; UI — `EntityIconPicker`.
- **Мобильный адаптив — три зоны** (≤768 / 769–1199 / ≥1200 px), классы на `<html>`, оверлей-дроверы, touch-first, `ConfirmDialog`, `useBackClose`; PWA — ручной app-shell, авто-обновление.

## Чего не делать

- Импортировать `@itphx/synth-ui/*` — пакет приватный, экспортирует только `package.json`.
- Делать `fetch`/`new WebSocket` в компонентах и сторах — только `synthApi`/`TransportClient`.
- Хардкодить цвета и размеры шрифта литералами — только CSS-переменные и `SEMANTIC_TYPOGRAPHY`.
- Добавлять svg или импортировать наборы иконок в обход `<Icon name>`.
- Использовать `window.confirm`/`alert` — `confirm()` + `ConfirmDialog`; звать `toast` в обход `notifyMessage`.
- Вводить react-router/URL-навигацию — навигация живёт в `useUIStore`.
- Персистить runtime-состояние и несериализуемые значения (`Set`, `Map`) без конвертации.
- Плодить второй транспорт, API-клиент или «глобальный стор на всё».
- Реэкспортировать в barrel `components/ui/index.ts` всё подряд — он намеренно частичный.

## Скиллы и команды (ADR-126)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Промпт и статистика (ADR-070)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Git и SSH-ключи (ADR-076)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Worktrees (ADR-114 §9)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Внешние события (ADR-089)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Decision-модели (ADR-084)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Сервисные ключи (ADR-052, этап I)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Webhooks (ADR-052, этап II)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Аддоны (ADR-086 §5, ADR-051/ADR-100)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Плагины (ADR-090, Ф6)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Пайплайны (ADR-101, Э7)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Мультимодальный ввод (ADR-115)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Лимиты запросов (ADR-023)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Сеть (ADR-099)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Обслуживание (ADR-091/ADR-092)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Аналитика и отчёты (ADR-102)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Идентичности профиля (ADR-089)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Внешние доступы (ADR-105 Ф4)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Совместимость провайдеров и моделей (ADR-117)

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Мобильный / PWA

Детали — [docs/ui/features.md](../../docs/ui/features.md).

## Тесты и сборка

- Тесты — колокейт с исходником: `src/**/*.test.{ts,tsx}` (`vitest.config.ts:16`), окружение jsdom.
- Из пакета: `pnpm test` (`vitest run`) / `pnpm test:watch`; из корня — `pnpm test`.
- Сборка `pnpm build` = `tsc -b && vite build`; typecheck `pnpm typecheck` (`tsc --noEmit`); lint `pnpm lint` (`eslint src/`). Порядок проверок — корневой `AGENTS.md`.
- В тестах не поднимать реальный транспорт/сеть — мокать `synthApi` и сторы.
- Раздача SPA и CSP: статику UI отдают core (`packages/core/src/server/app/static.ts`, standalone/`synth serve --ui`) и nginx (`docker/nginx-ui.conf.template`, k8s-поды) — `Content-Security-Policy` задаётся **единой** политикой в обеих точках (побуквенное совпадение и хэши инлайн-бутстрапов проверяет `static.test.ts`; `unsafe-inline`/`unsafe-eval` для скриптов не выдаются).

## Куда смотреть

| Тема | Куда |
|---|---|
| Стек и структура SPA | [ADR-019](../../docs/arch_decisions/adr-019-react-spa.md), [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md) |
| Транспорт и события | [ADR-024](../../docs/arch_decisions/adr-024-eventhub-transport.md) |
| Ошибки LLM / i18n | [ADR-041](../../docs/arch_decisions/adr-041-llm-error-taxonomy.md) |
| Гибридный режим | [ADR-042](../../docs/arch_decisions/adr-042-hybrid-mode.md) |
| Мобильный UI / PWA | [ADR-044](../../docs/arch_decisions/adr-044-mobile-adaptive-ui-pwa.md) |
| Общие инварианты, команды, порты | [корневой AGENTS.md](../../AGENTS.md) |
| PROP-154 (Ф1–Ф3) | секции дерева «Избранное» (первая, только проекты-группы) / «Архив» (внизу, collapsed), архивные сессии — в группе своего проекта с бейджем, сортировка — `treeSortMode` + циклер в тулбаре (`components/panels/left-panel/ProjectsTab.tsx`, `GroupNode.tsx`, `stores/userSettingsStore.ts`, `lib/sessionTreeSort.ts`), галочка `completed_at` + бейдж «архив» + действие «завершена» (`SessionTreeItem.tsx`), плашка «сессия завершена» над композером (`components/chat/CompletedSessionBanner.tsx` в `ChatTab.tsx`), API `sessions/{archive,unarchive,complete,pin}`, `projects/{archive,unarchive,favorite}`, `user-settings` (`lib/api/{sessions,projects,user-settings}.ts`), сторы merge `archived_at`/`completed_at`/`completed_by` (`mergeSession` в `stores/sessionsStore.ts`, `mergeProjectSummary` в `stores/projectsStore.ts`), загрузка архива
  `include_archived` в `loadSessions` (без отдельного `loadArchivedSessions`) и раскладка секций в `ProjectsTab`, догрузка закреплённых/избранных одним запросом `loadPinnedSessions()`/`loadFavoriteProjects()` (`GET /sessions?pinned=true`, `GET /projects?favorite=true`, мёрж по `id`, курсоры/`total` не трогают; `loadSessions` при замене списка сбрасывает `scopes` — группы переавтодогружают свои страницы), i18n `leftPanel.*`/`chat.completedBanner.*`/`project.archived` (`lib/i18n/messages/{ru,en}.ts`) |
| ADR-166 §1–4 (секции рабочей области, фокус, правая панель) | центр в 1–2 секции с общей осью `centerPaneAxis: 'row' | 'column'`: модель/экшены — `stores/centerTabs.ts` (`CenterPaneAxis`, `normalizeCenterPanes`, `normalizeCenterPaneAxis`, `clampCenterPaneRatio`) и `stores/centerTabsActions.ts` (`splitPane(tabId?, axis?)`/`openTabInOtherPane`/`openInOtherPane(tab, { axis, placement })`/`moveTabToPane`/`closePane`/`setCenterPaneAxis`/`setCenterPaneColumnRatio`, всё в `useUIStore` persist: `centerPanes`/`activePaneId`/`centerPaneRatio`/`centerPaneAxis`/`centerPaneColumnRatio`), каркас — `components/layout/CenterWorkspace.tsx` (`flex-col` при `column`, порог `CENTER_TWO_PANE_MIN_HEIGHT`, двойной клик по разделителю переключает ось) + `CenterTabs`/`CenterPanel` по `paneId`, `ResizeHandle` (`direction: 'x' | 'y'`), `lib/centerLayout.ts` (`CENTER_PANE_MIN_HEIGHT`, drop-кромки `pane-drop-edge-top/bottom:<paneId>` при одной секции), фокус секции (`pointerdown`/`focusin`/iframe → `setActivePane`, `data-pane-active`, подсветка активной секции), «Переместить в секцию …» по оси и «Открыть внизу» — `lib/centerPaneMenu.ts` (меню вкладки `CursorMenu` `components/ui/contextMenu.tsx`, деревья сессий `sessionChatTab` и файлов `fileViewerTab`/`openFileTab`), привязка правой панели (pane-strict) и её подпись — `components/layout/RightPanelSessionCaption.tsx` в `Sidebar`/`PanelShell` (сессия — только из `data.sessionId` активной вкладки активной секции; иначе проект / `rightPanel.noSession`), реестр типов — `components/layout/centerTabTypes.tsx`; терминал — «привязать существующий» (`components/terminal/TerminalAttachMenu.tsx`); тесты — `CenterWorkspace.test.tsx`, `CenterPanel.test.tsx`, `CenterTabs.panes.test.tsx`, `RightPanelSessionCaption.test.tsx`, `useUIStore.centerPanes.test.ts`; детали — [docs/ui/features.md](../../docs/ui/features.md) |
| Вкладки центра: закрепление, временные (preview), закрытие из меню | `CenterTab.pinned`/`preview` и инварианты (`isPinnedTab`/`isPreviewTab`, pinned-first в `normalizeCenterPanes`, `reorderPaneTabIdsInGroup`, `insertNewTabInPane`) — `stores/centerTabs.ts`; экшены `setTabPinned`/`makeTabPermanent` и жизненный цикл preview (`openTab`/`setActiveCenterTab`/`setPaneActiveTab`, `dirty` и drag → постоянная) — `stores/centerTabsActions.ts`; touch-гейт `isCoarsePointer()` — `lib/device.ts`; вид и меню (`CenterTabs`: «Закрепить/Открепить вкладку» первым, «Закрыть другие»/«Закрыть справа» и `destructive` «Закрыть все» через разделитель, массовые пункты не трогают закреплённые, курсив preview, иконка `pushpin` вместо крестика у pinned, middle-click по pinned игнорируется, двойной клик по вкладке снимает preview); `TreeNode.onDoubleClick` — двойной клик в дереве открывает постоянной; `preview: true` — навигационные открытия (`lib/fileTabs.ts` `FileTabTarget.preview`), `makeChatTabPermanent` — отправка (`useSessionComposer`) и ввод текста в композер (`ChatInput.handleInput`); i18n `center.pinTab`/`center.unpinTab`/`center.pinnedTab`/`center.closeOtherTabs`; тесты — `stores/useUIStore.centerTabs.{preview,pinned}.test.ts`, `CenterTabs.menu.test.tsx`, `TreeNode.doubleclick.test.tsx`, `*.preview.test.ts`, `lib/fileTabs.test.ts`; детали — [docs/ui/features.md](../../docs/ui/features.md) |
| Клавиатура (PROP-167, шаг 0) | matcher и хелперы — `lib/shortcuts.ts` (`matchShortcut`/`isImeEvent`/`isEditableEventTarget`/`isMacPlatform`/`handleDoubleEscape`, `DOUBLE_ESCAPE_WINDOW_MS`); шорткаты: `components/chat/search/ChatSearchLayer.tsx` (`mod+f`), `components/chat/useBackgroundHotkey.ts` (`mod+b`, композер помечен `data-chat-input="true"` в `ChatInput.tsx`), `components/chat/FileEditorTab.tsx` (`mod+s`, корень редактора — `data-file-editor-root`), `components/chat/QuestionDock.tsx` (`mod+enter`/`Esc`), `components/chat/navigator/ChatNavigatorLayer.tsx` (`alt+↑/↓`, `alt+p`), `components/terminal/TerminalView.tsx` (`mod+shift+enter`); двойной `Esc` = стоп (`ChatInput.tsx`); Tab-обход — `components/tree/TreeNode.tsx` (`role="treeitem"`), `components/layout/CenterTabs.tsx` (`role="tab"`, `tablist`), кольцо фокуса — `styles/design-system.css` (`[role="treeitem"]/[role="tab"]` исключены из сброса `:focus`); детали — [docs/ui/conventions.md](../../docs/ui/conventions.md) §«Клавиатура» |
| ADR-166 §5 (рейки панелей, `singleTab`) | рейки у краёв окна и закрепление панелей аддонов: `components/layout/PanelRail.tsx` (`PanelRail`, общие `PanelRailAddonButtons`/`PanelRailQuickButtons`, `usePinnedAddonPanels`), списки вкладок — `components/layout/panelTabsConfig.ts` (`LEFT_TABS`/`RIGHT_TABS`/`SESSION_SCOPED_TABS`), монтаж — `App.tsx`, на десктопе `LeftPanel`/`RightPanel` без `PanelTabs` (мобильные ряды — там же), единое открытие панели — `lib/addonTabs.ts` (`addonTabId`/`addonPanelTab`/`openAddonPanel({ singleTab, navigate })`: при `provides.ui.singleTab` — одна вкладка `addon-<pack>` и одна кнопка на рейке (entry = `panels[0]`), клик — фокус без сброса раздела, глубокая ссылка меняет `data.addonPanelId`; свёртка сохранённых вкладок — `reconcileSingleAddonTabs`/`collapseAddonTabs`; «Открыть внизу» — `center.openBelow`; `singleTab` в `GET /api/v2/addons/ui-catalog` и DTO `/packs`), мост v1 — `lib/addonBridge.ts` (`synth:context`: `host:'synth'`, `embedded:true`, `base`, `hostVersion?`, `token?` — панельный токен sandboxed-iframe; `sendContext()` — повторный `synth:context` для продления токена; `targetOrigin: '*'`, приём `origin === 'null'` при обязательном `event.source`; `buildAddonPanelUrl(..., { embed:false })` — «Открыть в новой вкладке» без `embed=1`), sandbox панели аддона — `components/addon/AddonPanelTab.tsx` (iframe в `sandbox` без `allow-same-origin` — opaque origin, `allow="clipboard-write; fullscreen"`; панельный токен `POST /api/v2/addons/:name/ui-session` — `lib/api/packs.ts` `createAddonUiSession` — и продление до `expiresAt`), кэш проверки `lib/addonAvailabilityCache.ts` (TTL 5 мин, инвалидация по каталогу) + keep-alive неактивных вкладок `addon-panel` в секции (`components/layout/centerTabTypes.tsx` `keepAlive: true`, `CenterPanel`), закрепления — `stores/userSettingsStore.ts` (`addonRailPins`/`setAddonRailPin`/`resolveAddonRailSide`, дефолт `left`, `PUT /user-settings` полным документом, i18n `panelRail.*`), каталог UI-панелей — `GET /api/v2/addons/ui-catalog` (`lib/api/packs.ts` `getAddonUiCatalog`, `stores/packsStore.ts` `uiCatalog`/`loadUiCatalog` + `hooks/useAddonUiCatalog.ts`, инвалидация по `packs.updated`; читают `PanelRail`, `AddonPanelTab`, `CenterTabs`), «Канбан» — `stores/workModalStore.ts` (`requestWorkModal('board')`, `nonce` различает повторные нажатия) + реакция `Header` (пересоздание `WorkModal` по `nonce`), имя открытой вкладки в шапке панели — `components/layout/PanelHeaderTitle.tsx` (`Sidebar`/`PanelShell`), ПКМ-закрепление — `CenterTabs` и `PanelRail`; тесты — `PanelRail.test.tsx`, `PanelRailPanels.test.tsx`, `Header.work-modal-request.test.tsx`, `PanelHeaderTitle.test.tsx`, `lib/addonTabs.test.ts`, `lib/addonBridge.test.ts`, `lib/addonAvailabilityCache.test.ts`, `AddonPanelTab.test.tsx`, `CenterPanel.test.tsx`; детали — [docs/ui/features.md](../../docs/ui/features.md) |

## MCP источника и причина (ADR-125)

Детали — [docs/ui/features.md](../../docs/ui/features.md).
