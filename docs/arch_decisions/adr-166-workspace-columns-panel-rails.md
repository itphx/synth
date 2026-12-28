# ADR-166: Рабочая область — две колонки вкладок и рейки панелей

> **Статус:** ✅ Реализовано
> **Дата:** 2026-12-28
> **Источник:** выделено из [ADR-165](./adr-165-workspace-two-columns-addon-panels.md) при разделении (решение владельца, 2026-12-28); решения по рейкам — обсуждение владельца 2026-12-28.
> **Связано:** [ADR-019](./adr-019-react-spa.md), [ADR-044](./adr-044-mobile-adaptive-ui-pwa.md), [ADR-095](./adr-095-god-object-decomposition.md), [ADR-132](./adr-132-ui-terminal.md), [ADR-154](./adr-154-archive-favorites-completed.md), [ADR-162](./adr-162-project-event-channel.md), [ADR-165](./adr-165-workspace-two-columns-addon-panels.md).
> Спецификации: [docs/ui/features.md](../ui/features.md), [docs/API_V2.md](../API_V2.md) §5.47/§5.49, `packages/ui/AGENTS.md`.

## Контекст

Центр — вкладки (`centerTabs` + `activeCenterTabId` в `useUIStore`, persist в localStorage),
тип вкладки зашит в `switch` (`CenterPanel`) и `TAB_ICONS` (`CenterTabs`). Левая и правая
панели — законченные сущности с горизонтальными переключателями вкладок вверху панели
(`PanelTabs`: слева 4 вкладки одной строкой, справа 9 — в две строки); свёрнутая панель
имеет ширину 0 — вместе с ней исчезает и переключатель. У аддонов с [ADR-165](./adr-165-workspace-two-columns-addon-panels.md)
появились UI-панели (`addon-panel` в центре), но запускать их можно только из админ-раздела
«Аддоны» → «Панели UI» → «Открыть в колонке». Референсы (VSCode, Obsidian, Hermes,
OpenChamber) показывают activity bar — вертикальную рейку иконок по краям окна, видимую
всегда. Docking-движок со сплитами и плавающими окнами избыточен для v1.

## Решение

### 1. Две колонки вкладок в центре (реализовано, этапы 1–2)

1–2 колонки. Модель `useUIStore` (persist): глобальный `centerTabs` + `centerPanes: { id,
tabIds, activeTabId }[]` + `activePaneId` + `centerPaneRatio`; `activeCenterTabId` остаётся
производной (активная вкладка активной колонки) — потребители не ломаются. Вкладка глобальна
и принадлежит ровно одной колонке; закрытие второй колонки переносит вкладки в первую;
пустая колонка не живёт; persisted-состояние без `centerPanes` мигрирует в одну колонку
(`normalizeCenterPanes`). Каркас — `CenterWorkspace` (`ResizeHandle`, минимум ~320 px на
колонку, 50/50 по умолчанию, вторая колонка разрешена при ≥769 px), `CenterTabs`/`CenterPanel`
параметризуются `paneId`. Вместо `switch`/`TAB_ICONS` — внутренний реестр `CENTER_TAB_TYPES`
(id, icon, render); публичным API не является. Типы v1: `chat` (параллельная сессия —
полноценный чат; дочерние read-only), `file-viewer`, `file-editor`, `terminal` (новый +
привязка существующего), `pipeline`, `pipeline-run`, `git-diff`, `commit-detail`,
`process-log`, `addon-panel`. Git-дерево остаётся в левой панели. Перенос вкладки — drag
между колонками, меню вкладки (`CursorMenu`), деревья сессий/файлов («Переместить в колонку
слева/справа»). **Плавающие окна** заложены в модель (`host: 'docked' | 'float'`), в v1 не
реализуются.

### 2. Мобильный пейджер (реализовано, этап 1)

На телефоне — одна колонка; сверху «пилюли» переключения колонок, свайп влево/вправо по
содержимому (порог ~60 px, pointer events, не срабатывает на горизонтально прокручиваемом
элементе); вторая колонка разрешена и на планшете.

### 3. Рейки панелей и закрепление панелей аддонов (этап 3 — реализовано)

**Десктоп (≥1200 px).** У внешних краёв окна — две вертикальные рейки: левая (до левой
панели) и правая (после правой), ширина ~44–48 px. Рейки видны всегда, в том числе когда
панель свёрнута, и **заменяют** верхние горизонтальные переключатели панелей на десктопе;
состав вкладок не меняется (слева — проекты, файлы, git, пайплайны; справа — те же 9
системных вкладок `RIGHT_TABS`, столбиком). Состав рейки: системные вкладки панели →
разделитель → закреплённые за эту сторону панели аддонов (иконка — `icon` из
`provides.ui.panels[]` с fallback `rocket`, подсказка — `title`). На правой рейке
дополнительно — быстрые кнопки **«Терминал»** (запуск/открытие терминала активной
сессии — тот же путь, что у кнопки терминала в шапке: живой или новый) и **«Канбан»**
(рабочее окно проекта на вкладке `board`) — по умолчанию на правой рейке (решение
владельца 2026-12-28); без активной сессии/проекта кнопки недоступны с подсказкой. Прежние кнопки «Терминал» (`TerminalHeaderButton`) и «Рабочая область» (`header-work-modal`) из верхней панели (`Header`) **убраны** — их роль взяла правая рейка (решение владельца 2026-12-28); модальное окно `WorkModal` по-прежнему живёт в `Header` и открывается запросом из рейки.

**Имя открытой вкладки в шапке панели.** Шапка панели показывает название активной вкладки
(`PanelHeaderTitle`: на десктопе — в `Sidebar`, на мобильном — в `PanelShell`) — на десктопе
подписи вкладок есть только в тултипах рейки (решение владельца 2026-12-28).

**Клик.** Системная вкладка: панель свёрнута → открыть панель и выбрать вкладку; панель
открыта на этой вкладке → свернуть панель; открыта на другой → переключить. Панель аддона:
открыть или сфокусировать center-вкладку `addon-panel` (`id: addon-<pack>-<panel>`) через
единую функцию `openAddonPanel(pack, panel)` (тот же путь, что «Открыть в колонке»;
`openTab` фокусирует уже открытую вкладку и переключает колонку). ПКМ по кнопке аддона —
«Открыть в соседней колонке», «Переместить налево/направо», «Открепить».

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
дополнительным рядом(ами) после системных вкладок, в правой панели — те же быстрые кнопки
«Терминал»/«Канбан». Тап открывает `addon-panel` в центре (незакреплённый дровер закрывается
сам). Планшет 769–1199 px — тоже горизонтальные ряды.

**Доступ к панелям аддонов.** В managed реестр паков (`GET /api/v2/packs`) — только ADMIN
([ADR-165](./adr-165-workspace-two-columns-addon-panels.md)), поэтому для рейки — узкий
read-роут **`GET /api/v2/addons/ui-catalog`**, доступный любому аутентифицированному
(решение владельца 2026-12-28): перечень UI-панелей активных паков (`name`, `version`,
`configured` — задан ли адрес UI, `panels[]`), без значения `uiBaseUrl`, служебных полей и
секретов; service-key с непустым `allowedProjects` — fail-closed (instance-операция, инвариант 21).

## Альтернативы

| Вариант | Почему нет |
|---|---|
| Оставить верхние `PanelTabs` и добавить рейку рядом | Дублирование одного переключателя в двух местах; решение владельца — рейка заменяет |
| Панели аддонов — вкладками правой панели | Отклонено: правая панель — законченная сущность (ADR-165) |
| Вертикальные рейки на мобильном | Нет места; там уже горизонтальные ряды в несколько строк |
| Закрепления только в localStorage | Не синхронизируются между устройствами; решение владельца — через профиль |
| Автозакрепление выключено по умолчанию | Решение владельца: при установке аддона — иконка на левую рейку |

## Последствия

- Десктоп: левая и правая панели теряют верхний ряд переключателей (остаются кнопка скрытия
  и тулбар вкладки); `PanelTabs` остаётся для мобильных и планшета.
- Закрепления живут в профиле (per-user документ `user-settings`, jsonb — без миграции схемы);
  без авторизации/оффлайн — дефолт `left`.
- Новый read-роут перечня UI-панелей активных паков (любой аутентифицированный).
- Центр: `addon-panel` — в общем реестре типов вкладок; новые типы добавляются одной записью.

## Статус в коде

- Этапы 1–2 (две колонки, мобильный пейджер) — реализованы: `stores/centerTabs.ts`
  (`normalizeCenterPanes`), `stores/centerTabsActions.ts` (`splitPane`/`openTabInOtherPane`/
  `openInOtherPane`/`moveTabToPane`/`closePane`), `stores/useUIStore.ts` (persist),
  `components/layout/CenterWorkspace.tsx`, `CenterTabs.tsx`, `CenterPanel.tsx`,
  `centerTabTypes.tsx`, `components/ui/contextMenu.tsx` (`CursorMenu`),
  `components/terminal/TerminalAttachMenu.tsx`.
- Этап 3 (рейки панелей, закрепление панелей аддонов, синхронизация закреплений) — реализован:
  `components/layout/PanelRail.tsx` (`PanelRail`, `PanelRailAddonButtons`/`PanelRailQuickButtons`,
  `usePinnedAddonPanels`), `components/layout/panelTabsConfig.ts` (`LEFT_TABS`/`RIGHT_TABS`/`SESSION_SCOPED_TABS`,
  `panelTabLabelKey`), `components/layout/PanelHeaderTitle.tsx`, `App.tsx` (монтаж реек),
  `LeftPanel`/`RightPanel` (без `PanelTabs` на десктопе; мобильные ряды), `lib/addonTabs.ts`
  (`addonPanelTab`/`openAddonPanel`), `stores/userSettingsStore.ts` (`addonRailPins`/`setAddonRailPin`/
  `resolveAddonRailSide`), `stores/workModalStore.ts` (`requestWorkModal`, «Канбан» → `Header` → `WorkModal`),
  `stores/packsStore.ts` (`uiCatalog`/`loadUiCatalog`), `hooks/useAddonUiCatalog.ts`,
  `components/addon/AddonPanelTab.tsx` (метаданные из каталога), `components/settings/AddonPackUiSection.tsx`
  (переключатель закрепления), `components/layout/CenterTabs.tsx` (иконка из каталога + ПКМ-закрепление),
  i18n `panelRail.*`/`addons.packs.ui.pin.*`.
- Core (`user-settings`, `addon-ui`): `storage/ports/user-settings-repository.ts` (`AddonRailPin`,
  `addonRailPins`), `sessions/user-settings-service.ts` (`normalizeAddonRailPins`), `server/routes/user-settings.ts`
  (wire `addon_rail_pins`, строгая валидация), `server/routes/addon-ui.ts` (`GET /addons/ui-catalog`,
  `checkServiceProjectProjection` fail-closed). Тесты: `addon-ui.test.ts`, `user-settings.test.ts`,
  `user-settings-store.test.ts`, `PanelRail.test.tsx`, `PanelRailPanels.test.tsx`,
  `Header.work-modal-request.test.tsx`, `PanelHeaderTitle.test.tsx`, `userSettingsStore.test.ts`,
  `packsStore.test.ts`, `route-access-census.test.ts`.

## История

- 2026-12-28 — выделено из ADR-165 при разделении (решение владельца: аддоны — в ADR-165, рабочая область и рейки — здесь); решения по рейкам — обсуждение владельца 2026-12-28.
- 2026-12-28 — решения владельца: быстрые кнопки «Терминал»/«Канбан» на правой рейке; read-роут `GET /api/v2/addons/ui-catalog` для любого аутентифицированного (доступ к панелям аддонов всем пользователям).
- 2026-12-28 — этап 3 реализован; имя открытой вкладки в шапке панели (`PanelHeaderTitle`); статус → ✅ Реализовано.
