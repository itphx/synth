# ADR-166: Рабочая область — две секции вкладок и рейки панелей

> **Статус:** ✅ Реализовано
> **Дата:** 2026-12-28
> **Источник:** выделено из [ADR-165](./adr-165-workspace-two-columns-addon-panels.md) при разделении (решение владельца, 2026-12-28); решения по рейкам — обсуждение владельца 2026-12-28.
> **Обновлено:** 2026-12-31 — мобильный режим (телефон и планшет, < 1200 px): раскладка секций только стопкой (ось `column`), сохранённая десктопная ось не применяется; в шапке секции — только «Разделить по горизонтали» (гейт по высоте `CENTER_TWO_PANE_MIN_HEIGHT`), переключателя оси и двойного клика по разделителю нет; старый мобильный «пейджер» (пилюли/свайп) удалён (решение владельца). Ранее (2026-12-29) — рабочая область сведена к одной оси раскладки `centerPaneAxis: 'row' | 'column'` (секции рядом или стопкой, доли по осям, двойной клик по разделителю меняет ориентацию), вход в вертикальную раскладку («Открыть внизу» и drop-зоны кромок содержимого), фокус секции (`pane-strict`) с подсветкой активной и подписью привязанной сессии в шапке правой панели; терминология UI «колонка» → «секция»; рейка для пака с `provides.ui.singleTab` — одна кнопка. Ранее (2026-12-28) — кнопка «Терминал» с рейки убрана совсем (терминалы — вкладка «Процессы»); иконка «Канбан» — `kanban`; порядок секций вкладки «Процессы»: Терминалы → Блокирующие саб-агенты → Фоновые саб-агенты → Блокирующие процессы → Фоновые процессы.
> **Связано:** [ADR-019](./adr-019-react-spa.md), [ADR-044](./adr-044-mobile-adaptive-ui-pwa.md), [ADR-095](./adr-095-god-object-decomposition.md), [ADR-132](./adr-132-ui-terminal.md), [ADR-154](./adr-154-archive-favorites-completed.md), [ADR-162](./adr-162-project-event-channel.md), [ADR-165](./adr-165-workspace-two-columns-addon-panels.md).
> Спецификации: [docs/ui/features.md](../ui/features.md), [docs/API_V2.md](../API_V2.md) §5.47/§5.49, `packages/ui/AGENTS.md`.

## Контекст

Центр — вкладки (`centerTabs` + `activeCenterTabId` в `useUIStore`, persist в localStorage),
тип вкладки зашит в `switch` (`CenterPanel`) и `TAB_ICONS` (`CenterTabs`). Левая и правая
панели — законченные сущности с горизонтальными переключателями вкладок вверху панели
(`PanelTabs`: слева 4 вкладки одной строкой, справа 9 — в две строки); свёрнутая панель
имеет ширину 0 — вместе с ней исчезает и переключатель. У аддонов с [ADR-165](./adr-165-workspace-two-columns-addon-panels.md)
появились UI-панели (`addon-panel` в центре), но запускать их можно только из админ-раздела
«Аддоны» → «Панели UI» → «Открыть в секции». Референсы (VSCode, Obsidian, Hermes,
OpenChamber) показывают activity bar — вертикальную рейку иконок по краям окна, видимую
всегда. Docking-движок со сплитами и плавающими окнами избыточен для v1.
Терминология: то, что раньше называлось «колонка», в UI и документации — **секция**
(`center.splitPane`, `center.closePane`): секции могут стоять и рядом, и стопкой.

## Решение

### 1. Две секции вкладок в центре и одна ось раскладки (реализовано, этапы 1–2 + 2026-12-29)

1–2 секции. Модель `useUIStore` (persist): глобальный `centerTabs` + `centerPanes: { id,
tabIds, activeTabId }[]` + `activePaneId` + `centerPaneAxis: 'row' | 'column'` (ось раскладки
двух секций, дефолт `row`, `normalizeCenterPaneAxis`) + доли по осям: `centerPaneRatio` (для
`row`) и `centerPaneColumnRatio` (для `column`; дефолт 0.5, `clampCenterPaneRatio` 0.2…0.8).
`activeCenterTabId` остаётся производной (активная вкладка активной секции) — потребители не
ломаются. Вкладка глобальна и принадлежит ровно одной секции; закрытие второй секции
переносит вкладки в первую; пустая секция не живёт; при одной секции ось всегда `row`
(сброс в `applyPanes`/`moveTab` и при закрытии последней вкладки второй секции);
persisted-состояние без `centerPanes` мигрирует в одну секцию (`normalizeCenterPanes`).
Каркас — `CenterWorkspace`: две секции с `ResizeHandle` (`direction: 'x' | 'y'`), минимум
~320 px по ширине и 180 px по высоте (`CENTER_PANE_MIN_WIDTH`/`CENTER_TWO_PANE_MIN_WIDTH`,
`CENTER_PANE_MIN_HEIGHT`/`CENTER_TWO_PANE_MIN_HEIGHT` в `lib/centerLayout.ts`); порог по оси
раскладки: при `row` — ширина, при `column` — высота; не помещается — показывается только
активная секция (состояние второй сохраняется). При `column` контейнер — `flex-col`
(`data-pane-axis`/`data-pane-layout`), разделитель горизонтальный (`direction="y"`,
`cursor-row-resize`, `aria-orientation="horizontal"`); **двойной клик по разделителю**
переключает ось `row ↔ column` (подсказка `center.splitHandleToggleHint`). `CenterTabs`/`CenterPanel`
параметризуются `paneId`. Вместо `switch`/`TAB_ICONS` — внутренний реестр
`CENTER_TAB_TYPES` (id, icon, render); публичным API не является. Типы v1: `chat`
(параллельная сессия — полноценный чат; дочерние read-only), `file-viewer`, `file-editor`,
`terminal` (новый + привязка существующего), `pipeline`, `pipeline-run`, `git-diff`,
`commit-detail`, `process-log`, `addon-panel`. Git-дерево остаётся в левой панели. Перенос
вкладки — drag между секциями, меню вкладки (`CursorMenu`), деревья сессий/файлов
(«Переместить в секцию слева/справа» при `row`, «выше/ниже» при `column` — `lib/centerPaneMenu.ts`).
**Плавающие окна** заложены в модель (`host: 'docked' | 'float'`), в v1 не реализуются.

### 2. Вход в вертикальную раскладку: «Открыть внизу» и drop-зоны кромок (реализовано, 2026-12-29)

- `openInOtherPane(tab, opts?)` принимает `{ axis?: 'row' | 'column'; placement?: 'before' | 'after' }`
  (`placement` по умолчанию `after`): новая вкладка при одной секции создаёт вторую на
  запрошенной оси и с запрошенным местом (первой/сверху при `before`); уже открытая вкладка
  переносится/фокусируется в соседней секции, при двух секциях `axis` **меняет ось**.
  `splitPane(tabId?, axis?)` тоже задаёт ось новой секции.
- Пункт **«Открыть внизу»** (`center.openBelow`) — в деревьях сессий (`ProjectsTab`) и файлов
  (`FilesTab`, только для файла) и в ПКМ по кнопке панели аддона на рейке (`PanelRail`):
  `openInOtherPane(tab, { axis: 'column' })`. Направленные подписи меню зависят от оси
  (`lib/centerPaneMenu.ts`: `center.moveToPaneLeft/Right` для `row`,
  `center.moveToPaneUp/Down` для `column`).
- Drop-зоны **верхней/нижней кромки** содержимого при одной секции
  (`pane-drop-edge-top:<paneId>` → `placement: 'before'`, `pane-drop-edge-bottom:<paneId>` →
  `placement: 'after'`; префиксы и разбор — `lib/centerLayout.ts`, `parsePaneDropEdge`):
  сброс вкладки на кромку → `openInOtherPane(tab, { axis: 'column', placement })`. При двух
  секциях кромки не рендерятся (работают `pane-drop:<paneId>`).

### 3. Мобильный режим: только стопка (2026-12-31; пейджер удалён)

Мобильный режим — телефон **и** планшет (`deviceType !== 'desktop'`, < 1200 px;
`isMobileLayout`/`effectivePaneAxis` в `stores/centerTabs.ts`). Раскладка секций там —
**только горизонтальным разделением**: ось `column`, секции стопкой, разделитель
горизонтальный (`direction="y"`, `aria-orientation="horizontal"`, `cursor-row-resize`) —
рисуется та же раскладка `[data-center-two-panes]`, что и на десктопе (обе секции в DOM).
Сохранённое в сторе значение `centerPaneAxis` (для десктопа) на мобильном **не применяется
и не перезаписывается** — эффективная ось = `'column'`.

Кнопки шапки секции (`PaneHeaderActions`) на мобильном: при одной секции — только «Разделить
по горизонтали» (`split-pane-column`) и «Развернуть на весь экран» (`pane-fullscreen`),
кнопки «Разделить по вертикали» (`split-pane`) нет; при двух секциях — `pane-expand`,
`pane-fullscreen` (у второй ещё `close-pane`), переключателя `toggle-pane-axis` нет; иконка
`pane-expand` считается по эффективной оси (`expand-up-down-line`/`contract-up-down-line`).
Двойной клик по разделителю на мобильном ось **не переключает** (подсказки
`center.splitHandleToggleHint` нет). Гейт кнопки горизонтального разделения — **высота**
центральной области (`CENTER_TWO_PANE_MIN_HEIGHT` = 2×180 + 8 = 368 px; `CenterTabs` измеряет
`[data-center-workspace]`), вертикальное разделение (только десктоп) — по-прежнему шириной
стрипа (`CENTER_TWO_PANE_MIN_WIDTH`). Узкий/низкий контейнер — по-прежнему одна активная
секция (`data-pane-narrow`, состояние второй сохраняется).

Прежний мобильный «пейджер» (пилюли `data-pane-switcher`/`data-pane-pill`, свайп
`CENTER_SWIPE_THRESHOLD`, контейнер `data-pane-pager`, i18n `center.paneSwitcher`) **удалён
полностью** (решение владельца, 2026-12-31).

### 4. Фокус секции, подсветка и привязка правой панели (pane-strict, реализовано 2026-12-29)

- `activePaneId` — **секция фокуса**. Правая/левая панели и «Канбан» по-прежнему читают
  производный `activeCenterTabId` — теперь это активная вкладка активной секции фокуса.
- `CenterPanel` переводит активность на секцию по `pointerdown` (capture) и `focusin` внутри
  содержимого (в т.ч. фокус в iframe аддона — `focusin` приходит на `iframe`; страховка —
  `window.blur` с проверкой `document.activeElement`), только если секция не активна
  (`setActivePane`) — лишних `setState` на каждый клик нет. На секции — `data-pane-active`;
  при двух видимых секциях по верхнему краю содержимого активной — тонкая акцентная линия
  (`showActiveHighlight`; абсолютная, layout не сдвигает; при одной секции и в режимах одной
  секции — фулскрин, расширение, узкий контейнер — подсветки нет).
- **Подпись привязанной сессии в шапке правой панели** (`RightPanelSessionCaption` в
  `Sidebar`/`PanelShell`): показывается только при двух секциях и строго (`pane-strict`) —
  `sessionId` берётся только из `data.sessionId` активной вкладки активной секции → имя
  сессии (fallback — `sessionId`); вкладка без явного `sessionId` (файл, аддон) сессии не
  даёт; иначе `selectedProjectId` → имя проекта; иначе «Нет сессии» (`rightPanel.noSession`,
  подсказка `rightPanel.sessionCaptionHint` — «Правая панель привязана к активной секции»).

### 5. Рейки панелей и закрепление панелей аддонов (этап 3 — реализовано)

**Десктоп (≥1200 px).** У внешних краёв окна — две вертикальные рейки: левая (до левой
панели) и правая (после правой), ширина ~44–48 px. Рейки видны всегда, в том числе когда
панель свёрнута, и **заменяют** верхние горизонтальные переключатели панелей на десктопе;
состав вкладок не меняется (слева — проекты, файлы, git, пайплайны; справа — те же 9
системных вкладок `RIGHT_TABS`, столбиком). Состав рейки: системные вкладки панели →
разделитель → закреплённые за эту сторону панели аддонов (иконка — `icon` из
`provides.ui.panels[]` с fallback `rocket`, подсказка — `title`). На правой рейке
дополнительно — быстрая кнопка **«Канбан»** (рабочее окно проекта на вкладке `board`, иконка `kanban`) — по умолчанию на правой рейке (решение владельца 2026-12-28); без активной сессии/проекта кнопка недоступна с подсказкой. Кнопка «Терминал» на рейке **не выводится** (решение владельца 2026-12-28: убрана; терминалы — вкладка «Процессы»). Прежние кнопки «Терминал» (`TerminalHeaderButton`) и «Рабочая область» (`header-work-modal`) из верхней панели (`Header`) тоже **убраны**; модальное окно `WorkModal` по-прежнему живёт в `Header` и открывается запросом из рейки.

**Имя открытой вкладки в шапке панели.** Шапка панели показывает название активной вкладки
(`PanelHeaderTitle`: на десктопе — в `Sidebar`, на мобильном — в `PanelShell`) — на десктопе
подписи вкладок есть только в тултипах рейки (решение владельца 2026-12-28).

**Клик.** Системная вкладка: панель свёрнута → открыть панель и выбрать вкладку; панель
открыта на этой вкладке → свернуть панель; открыта на другой → переключить. Панель аддона:
открыть или сфокусировать center-вкладку `addon-panel` (`id: addon-<pack>-<panel>`, у пака с
`singleTab` — `addon-<pack>`) через единую функцию `openAddonPanel(pack, panel)` (тот же путь,
что «Открыть в секции»; `openTab` фокусирует уже открытую вкладку и переключает секцию).
ПКМ по кнопке аддона —
«Открыть в соседней секции» (`panelRail.openInOtherPane`), «Открыть внизу» (`center.openBelow`),
«Переместить налево/направо», «Открепить».

**Пак с `provides.ui.singleTab: true`** ([ADR-165](./adr-165-workspace-two-columns-addon-panels.md) §2):
на рейке **одна кнопка** на пак (entry-панель = `panels[0]`), вкладка — `addon-<pack>`; в
ПКМ-меню нет пунктов «Открыть в соседней секции»/«Открыть внизу» (вкладка одна), закрепление
(пин) — по entry-панели (согласовано с ПКМ-закреплением в `CenterTabs` и блоком «Панели UI»);
клик — фокус существующей вкладки без сброса раздела (глубинная ссылка из «Аддоны» →
«Панели UI» меняет `data.addonPanelId`/`title`, `navigate: true`).

**Закрепление** — личное per-user: сторона `left | right | none`, **синхронизируется через
профиль** — новое поле per-user документа `user-settings` (`GET/PUT /api/v2/user-settings`,
ADR-154 Ф2; snake_case на проводе `addon_rail_pins`), запись существующим путём + событие
`user_settings.updated` (личный канал). Храним только ключи `{ pack, panel, side }`; кнопки
резолвятся по реестру паков — удалённый аддон/панель исчезает из рейки сам. **Дефолт для
панели без записи — `left`** (при установке аддона его панели появляются на левой рейке);
«открепить» пишет `none` явно. Задаётся: блок «Панели UI» в «Аддоны», контекстное меню
center-вкладки `addon-panel`, ПКМ по кнопке рейки. **Бейджи-счётчики** на кнопках рейки — не
в v1 (место заложить).

**Мобильный и планшет (≤1199 px).** Реек нет: переключатели — горизонтальные ряды в панели,
как сейчас (`PanelTabs` остаётся для мобильных); закреплённые за эту сторону панели аддонов —
дополнительным рядом(ами) после системных вкладок, в правой панели — та же быстрая кнопка
«Канбан». Тап открывает `addon-panel` в центре (незакреплённый дровер закрывается
сам). Планшет 769–1199 px — тоже горизонтальные ряды.

**Доступ к панелям аддонов.** В managed реестр паков (`GET /api/v2/packs`) — только ADMIN
([ADR-165](./adr-165-workspace-two-columns-addon-panels.md)), поэтому для рейки — узкий
read-роут **`GET /api/v2/addons/ui-catalog`**, доступный любому аутентифицированному
(решение владельца 2026-12-28): перечень UI-панелей активных паков (`name`, `version`,
`configured` — задан ли адрес UI, `singleTab` — `provides.ui.singleTab`, `panels[]`), без
значения `uiBaseUrl`, служебных полей и секретов; service-key с непустым `allowedProjects` —
fail-closed (instance-операция, инвариант 21).

## Альтернативы

| Вариант | Почему нет |
|---|---|
| Оставить верхние `PanelTabs` и добавить рейку рядом | Дублирование одного переключателя в двух местах; решение владельца — рейка заменяет |
| Панели аддонов — вкладками правой панели | Отклонено: правая панель — законченная сущность (ADR-165) |
| Вертикальные рейки на мобильном | Нет места; там уже горизонтальные ряды в несколько строк |
| Закрепления только в localStorage | Не синхронизируются между устройствами; решение владельца — через профиль |
| Автозакрепление выключено по умолчанию | Решение владельца: при установке аддона — иконка на левую рейку |
| Два отдельных состояния раскладки (рядом / стопкой) | Одна ось `centerPaneAxis`: вторая секция либо рядом, либо стопкой — состояние одно, разделитель один, двойной клик переключает ориентацию |
| Активность секции только по клику в её шапку | Активной должна становиться секция, где пользователь работает (в т.ч. iframe аддона) — `pointerdown`/`focusin` ловят это без лишних кликов |
| Правая панель берёт сессию из любой вкладки (`sessionId ?? selectedProjectId`) | Строго (`pane-strict`): вкладка без явной сессии (файл, аддон) сессии не даёт, иначе панель показывает чужую сессию |

## Последствия

- Десктоп: левая и правая панели теряют верхний ряд переключателей (остаются кнопка скрытия
  и тулбар вкладки); `PanelTabs` остаётся для мобильных и планшета.
- Закрепления живут в профиле (per-user документ `user-settings`, jsonb — без миграции схемы);
  без авторизации/оффлайн — дефолт `left`.
- Новый read-роут перечня UI-панелей активных паков (любой аутентифицированный).
- Центр: `addon-panel` — в общем реестре типов вкладок; новые типы добавляются одной записью.
- Ось раскладки и вертикальная доля персистятся (`centerPaneAxis`, `centerPaneColumnRatio`);
  при одной секции ось сбрасывается в `row`. Пределы долей — 0.2…0.8 (`clampCenterPaneRatio`).
- Смена активной секции переводит привязанную правую панель на её сессию — это видно по
  подписи в шапке (`RightPanelSessionCaption`), при одной секции подписи нет.
- Терминология UI: «колонка» → «секция» (`center.splitPane`, `center.moveToPane*`,
  `center.closePane`, `panelRail.openInOtherPane`, `addons.packs.ui.open`).
- Пак с `provides.ui.singleTab` занимает одну кнопку на рейке и одну вкладку `addon-<pack>`
  (ADR-165 §2).

## Статус в коде

- Модель и экшены: `stores/centerTabs.ts` (`normalizeCenterPanes`, `normalizeCenterPaneAxis`,
  `isMobileLayout`, `effectivePaneAxis`,
  `CenterPaneAxis`, `DEFAULT_CENTER_PANE_AXIS`, `DEFAULT_CENTER_PANE_COLUMN_RATIO`,
  `clampCenterPaneRatio`), `stores/centerTabsActions.ts` (`splitPane(tabId?, axis?)`,
  `openTabInOtherPane`, `openInOtherPane(tab, { axis, placement })`, `moveTabToPane`,
  `closePane` (сброс оси), `setCenterPaneAxis`, `setCenterPaneColumnRatio`, `collapseAddonTabs`),
  `stores/useUIStore.ts` (persist `centerPaneAxis`/`centerPaneColumnRatio`).
- Каркас и раскладка: `components/layout/CenterWorkspace.tsx` (`flex-col` при `column`,
  порог по высоте, `data-pane-axis` — эффективная ось, `data-pane-narrow` — узкий контейнер,
  двойной клик → `togglePaneAxis` только на десктопе, drop-зоны кромок),
  `components/layout/ResizeHandle.tsx` (`direction: 'x' | 'y'`, `onDoubleClick`, `title`,
  `aria-orientation`), `lib/centerLayout.ts` (`CENTER_PANE_MIN_HEIGHT`,
  `CENTER_TWO_PANE_MIN_HEIGHT`, `PANE_DROP_EDGE_TOP_PREFIX`/`PANE_DROP_EDGE_BOTTOM_PREFIX`,
  `parsePaneDropEdge`), `lib/centerPaneMenu.ts` (`paneMoveItem`, `centerPaneOpenItems`),
  `components/layout/CenterTabs.tsx` (подписи пунктов по эффективной оси, пин по entry-панели для `singleTab`,
  гейты разделения: ширина стрипа → `canSplitRow`, высота `[data-center-workspace]` → `canSplitColumn`),
  `components/layout/PaneHeaderActions.tsx` (состав кнопок по режимам десктоп/мобильный),
  `components/layout/centerTabTypes.tsx`, `components/ui/contextMenu.tsx` (`CursorMenu`),
  `components/terminal/TerminalAttachMenu.tsx`.
- Вход в вертикальную раскладку: `components/panels/left-panel/ProjectsTab.tsx`,
  `components/panels/left-panel/FilesTab.tsx` (пункт «Открыть внизу»), `PanelRail.tsx`
  (ПКМ по кнопке панели аддона).
- Фокус секции и правая панель: `components/layout/CenterPanel.tsx` (`data-pane-active`,
  `pointerdown`/`focusin` capture, `window.blur`-страховка, `showActiveHighlight`, drop-зоны
  кромок), `components/layout/RightPanelSessionCaption.tsx` (в `Sidebar.tsx` и `PanelShell.tsx`).
- Этап 3 (рейки панелей, закрепление панелей аддонов, синхронизация закреплений): `components/layout/PanelRail.tsx`
  (`PanelRail`, `PanelRailAddonButtons`/`PanelRailQuickButtons`, `usePinnedAddonPanels` — одна
  кнопка на `singleTab`-пак), `components/layout/panelTabsConfig.ts` (`LEFT_TABS`/`RIGHT_TABS`/`SESSION_SCOPED_TABS`,
  `panelTabLabelKey`), `components/layout/PanelHeaderTitle.tsx`, `App.tsx` (монтаж реек),
  `LeftPanel`/`RightPanel` (без `PanelTabs` на десктопе; мобильные ряды), `lib/addonTabs.ts`
  (`addonTabId`/`addonPanelTab`/`openAddonPanel`/`reconcileSingleAddonTabs`),
  `stores/userSettingsStore.ts` (`addonRailPins`/`setAddonRailPin`/`resolveAddonRailSide`),
  `stores/workModalStore.ts` (`requestWorkModal`, «Канбан» → `Header` → `WorkModal`),
  `stores/packsStore.ts` (`uiCatalog`/`loadUiCatalog`), `hooks/useAddonUiCatalog.ts`,
  `components/addon/AddonPanelTab.tsx` (метаданные из каталога, URL для `singleTab`),
  `components/settings/AddonPackUiSection.tsx` (переключатель закрепления, подсказка `singleTab`,
  `navigate: true`), i18n `center.splitPane`/`center.moveToPaneUp|Down`/`center.openBelow`/
  `center.splitHandleToggleHint`/`panelRail.*`/`rightPanel.sessionCaptionHint`/
  `rightPanel.noSession`/`addons.packs.ui.pin.*`.
- Core (`user-settings`, `addon-ui`): `storage/ports/user-settings-repository.ts` (`AddonRailPin`,
  `addonRailPins`), `sessions/user-settings-service.ts` (`normalizeAddonRailPins`), `server/routes/user-settings.ts`
  (wire `addon_rail_pins`, строгая валидация), `server/routes/addon-ui.ts` (`GET /addons/ui-catalog`,
  `singleTab` в `AddonUiCatalogPack`, `checkServiceProjectProjection` fail-closed). Тесты: `addon-ui.test.ts`, `user-settings.test.ts`,
  `user-settings-store.test.ts`, `PanelRail.test.tsx`, `PanelRailPanels.test.tsx`,
  `Header.work-modal-request.test.tsx`, `PanelHeaderTitle.test.tsx`, `userSettingsStore.test.ts`,
  `packsStore.test.ts`, `route-access-census.test.ts`.
- Тесты волны 2026-12-29: `stores/useUIStore.centerPanes.test.ts` (ось, `columnRatio`,
  `openInOtherPane` с `axis`/`placement`, сброс оси в `closePane`), `components/layout/CenterWorkspace.test.tsx`
  (стопка, порог по высоте, двойной клик, разбор кромок), `components/layout/CenterPanel.test.tsx`
  (drop-зоны кромок, фокус секции, подсветка), `components/layout/RightPanelSessionCaption.test.tsx`,
  `components/layout/PanelRail.test.tsx` (`singleTab`, «Открыть внизу»),
  `left-panel/{ProjectsTab,FilesTab}.open-in-other-pane.test.tsx`.

## История

- 2026-12-28 — выделено из ADR-165 при разделении (решение владельца: аддоны — в ADR-165, рабочая область и рейки — здесь); решения по рейкам — обсуждение владельца 2026-12-28.
- 2026-12-28 — решения владельца: быстрые кнопки «Терминал»/«Канбан» на правой рейке; read-роут `GET /api/v2/addons/ui-catalog` для любого аутентифицированного (доступ к панелям аддонов всем пользователям).
- 2026-12-28 — этап 3 реализован; имя открытой вкладки в шапке панели (`PanelHeaderTitle`); статус → ✅ Реализовано.
- 2026-12-28 — решение владельца: кнопка «Терминал» с рейки убрана, иконка «Канбан» — `kanban`, порядок секций «Процессов»: терминалы → блокирующие саб-агенты → фоновые саб-агенты → блокирующие процессы → фоновые процессы.
- 2026-12-29 — вертикальная раскладка: одна ось `centerPaneAxis` (`row`/`column`), доли по осям (`centerPaneRatio`/`centerPaneColumnRatio`), порог по высоте, `ResizeHandle.direction`, двойной клик по разделителю меняет ориентацию; вход — «Открыть внизу» и drop-зоны кромок содержимого; терминология UI «колонка» → «секция».
- 2026-12-29 — фокус секции (`pane-strict`): `pointerdown`/`focusin` (в т.ч. iframe аддона) переводят активную секцию, подсветка активной при двух секциях, подпись привязанной сессии в шапке правой панели (`RightPanelSessionCaption`).
- 2026-12-29 — рейка для пака с `provides.ui.singleTab`: одна кнопка (entry-панель = `panels[0]`), пункты «Открыть в соседней секции/внизу» скрыты, пин по entry-панели; `singleTab` в `GET /api/v2/addons/ui-catalog`.
