# MCP-контракт гибрида (ADR-125)

- `types/mcp.ts`: `McpRemoteMode` (`auto|relay|tools`) и поле `remoteMode` в записи реестра; `McpServerEffective.source` (`'local'|'server'`) и `error` (причина недоступности, без секретов); типы `RemoteMcpServerInfo`/`RemoteMcpToolInfo`/`RemoteMcpToolsResponse`/`RemoteMcpCallRequest`/`RemoteMcpCallResult`/`McpRemoteAttachment` (шейп результата — как у протокола исполнителя 5).
- `types/project.ts`: `ProjectMcpSettings.remoteSeeded` — маркер идемпотентного авто-сида серверных MCP-дефолтов.
- `types/service-keys.ts`: семейство скоупов `mcp` и скоуп `mcp:invoke` (ADR-052).
- `types/message-stream.ts`: `InstanceCapabilities.features.remoteMcp` — аддитивный признак поддержки удалённого MCP в `GET /api/v2/meta`; `InstanceCapabilities.features.users` — аддитивный признак, что инстанс обслуживает `/api/v2/users*` (управление пользователями): managed — всегда; core standalone — нет; core в гибриде — есть, пока удалённый backend подключён и прокси перенаправляет запрос. Отсутствие поля/признака = «фичи нет» (fail-closed, как `remoteMcp`).
