# Удалённый MCP для гибрида (ADR-125)

- **Контракт `tools`:** `routes/mcp-remote.ts` — `GET /api/v2/mcp/remote/servers`, `GET /api/v2/mcp/remote/tools?server=`, `POST /api/v2/mcp/remote/call`; монтируется в `routes/mcp.ts`. Секреты и URL с креденшелами в ответы/ошибки не попадают.
- **Relay:** `routes/mcp.ts` монтирует core-фабрику `createMcpRelayRoutes` (`@itphx/synth-core`) — `POST /api/v2/mcp/relay/:name` (stateless, JSON-режим); `GET`/`DELETE` → `405 MCP_RELAY_SESSIONLESS`. На локальном инстансе маршрута нет.
- **Авторизация:** `requireAuth`; для service-key — scope `mcp:invoke` (семейство `mcp:*`) через `requireScopeForServiceKey`. Дополнительных approval/квот нет.
- **Признак фичи:** `app/mount-routes.ts` → `getFeatures: () => ({ remoteMcp: true })` в `GET /api/v2/meta` (аддитивно, без аутентификации); у клиента без признака фича выключена.
- **Признак контура пользователей:** там же `getFeatures: () => ({ remoteMcp: true, users: true })` — маршрут `/api/v2/users*` (управление пользователями) смонтирован в backend (`src/routes/users.ts`), поэтому контур есть **всегда** и признак `users` объявляется `true`. В core standalone маршрута нет (`users: false`), а в core в гибриде — `true` лишь пока подключён удалённый backend (тогда core проксирует `/api/v2/users` на него). Отсутствие признака у клиента = «фичи нет» (fail-closed).
