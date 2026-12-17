# Метрики исполнителя (ADR-077 шаг 7d; ADR-094)

Исполнитель — отдельный процесс, поэтому у него **свой** `/metrics` (вне
префиксов, как у backend'а): выключено → `404`, без bearer-токена → `401`, с
токеном → `200` (exposition 0.0.4, `Cache-Control: no-store`). Отдельного
токена не заводим — тот же, что у остальных эндпоинтов исполнителя. Включение —
`SYNTH_EXECUTOR_METRICS_ENABLED=true` (строгий bool, дефолт `false`); реестр
создаётся **лениво** (динамический `import()`) — выключенный `/metrics` не
тянет ядро в процесс воркера.

- Реестр — **тот же** `MetricsRegistry` из core (peer-зависимость пакета) и тот
  же рендер exposition 0.0.4: второй реестр/рендер в проекте не заводим.
- Серии (`src/metrics.ts`): `synth_executor_commands_total{outcome}` (исход
  `ok`/`error`/`timeout`/`cancelled`), `synth_executor_inflight`,
  `synth_executor_exec_duration_seconds`, `synth_executor_mcp_servers{status}`
  (`idle`/`up`/`down`).
- **Двойного счёта нет:** тот же счётчик `synth_executor_commands_total` есть
  на control plane, но там он считает **доставленные** вызовы, а здесь —
  **исполненные** команды. Суммировать серии двух job'ов нельзя; различать по
  `job` (см. `docs/OBSERVABILITY.md` §«Исполнитель (split-режим)»).
- Ошибка метрик не влияет на исполнение команды (вызовы обёрнуты в
  try/catch); идентификаторов (адресов, id команд, имён MCP-серверов) в
  лейблах нет.
