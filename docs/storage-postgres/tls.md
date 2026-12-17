# TLS соединения с PostgreSQL (ADR-099 × ADR-097)

Единый источник доверия — `security.tls` (ADR-099); драйвер **не** читает конфиг
сам, а получает уже собранные `ssl`-опции `pg` из shared-хелпера
`buildPostgresSslOptions` (резолверы `resolveTlsConfig`/`resolveTlsTrust`, см.
`packages/shared/AGENTS.md`). В `pool.ts` (`createPostgresConnection`):

- `storage.postgres.sslmode` (`disable` | `require` | `verify-full`; алиас
  `verify-ca` → `verify-full` с warn) — режим TLS; при `require`/`verify-full`
  CA и клиентский серт (mTLS) берутся из `security.tls` (`caFile`/`caPem`/
  `certFile`/`keyFile`). **Fail-closed:** `verify-full` без сконфигурированного CA
  бросает ошибку — никакого тихого `rejectUnauthorized:false`. Не задан — прежнее
  поведение (legacy-поле `ssl` либо без TLS), чтобы не ломать dev-сервер без TLS.
- **TLS-параметры в DSN запрещены** (`findDsnTlsParams`/`DSN_TLS_PARAMS`):
  `sslmode`/`sslrootcert`/`sslcert`/`sslkey`/… в `storage.postgres.dsn` отвергаются
  с внятной ошибкой. Причина — в `pg`: он накладывает распарсенный
  `connectionString` **поверх** явного конфига (`Object.assign({}, config,
  parse(connectionString))`), поэтому `sslmode` из DSN молча перекрывает
  переданный `ssl`-объект — вплоть до отключения TLS. Политика доверия задаётся
  только `storage.postgres.sslmode` + `security.tls`.

Позиционная нумерация `seq` (`UNIQUE(session_id, seq)`, нормализация `1..n` при
записи) — см. «Схема — источник истины» выше (не дублируется); монотонный `ord`
(ADR-118) — рядом с ней, `seq` не заменяет.
