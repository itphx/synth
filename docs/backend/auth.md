# Аутентификация

- Порядок в `getCurrentUser`: service-key (`synth_svc_…`, ADR-052 — синтетический пользователь `{id:'service:<keyId>', roles}` + `scopes`/`allowedProjects`) → cookie `user_session` → debug test-users (по `Authorization`) → OIDC JWT (если `oidc.enabled`) → единый API-key (`SYNTH_API_KEY`, вне debug/OIDC; роли — `auth.apiKeyRoles`, дефолт `USER`, ADMIN только явной настройкой; сравнение — `apiKeyEquals` на sha256 + `timingSafeEqual`). Резолвер ключа — `config.resolveServiceKey` (`ServiceApiKeyStore.resolveBySecret` + `touch`), неизвестный/отозванный/истёкший → 401.
- OIDC (`src/auth/oidc.ts`, ADR-099): дискавери, обмен кода/пароля и чтение JWKS идут через `egressFetch` (единое доверие TLS/CA), а `createRemoteJWKSet` получает **явный** транспорт `customFetch: (url, init) => egressFetch(url, init)` — не зависит от глобального состояния dispatcher. `POST /auth/logout` отзывает refresh-токен IdP — `revokeRefreshToken` (RFC 7009, `revocation_endpoint` из discovery, таймаут ~3 с, **best-effort**: ошибка/недоступность глушится и не меняет `204`, в лог только статус без тела и токена; нет `revocation_endpoint` — тихий no-op). Сам refresh-токен живёт только в памяти записи сессии (`ServerSession.refreshToken`, узкий аксессор `getSessionRefreshToken`) и не входит ни в один DTO; истечение TTL сетевой revoke не делает (осознанно).
- Scope-гейты service-key (`scopeGuard`/`serviceProjectProjection`, `src/auth/service-scope.ts`) работают поверх `requireAuth`/`requirePermission`: ограничивают только service-key (`403 SCOPE_REQUIRED`/`PROJECT_FORBIDDEN`), для интерактивных кред — no-op.
- **Guard plugin-bound токена (ADR-090 Ф7, Уровень 2)** — `src/auth/plugin-scope.ts`
  (`requirePluginTokenBinding`): монтируется на `/api/v2/*` **после** `attachUser` (service-кредентал
  уже в контексте) и **до** роутов, поэтому правило действует на все серверные API. Ключ с
  привязкой `plugin_id` принимается только с заголовком `X-Synth-Plugin-Id` и тем же значением
  (иначе 403 `PLUGIN_ID_MISMATCH`), со scope `plugins:invoke` (иначе 403 `SCOPE_REQUIRED`) и — при
  `plugins.hybrid.mode: 'allowlist'` — с именем плагина в серверном allow-list (иначе 403
  `PLUGIN_NOT_ALLOWED`). Fail-closed; enforcement — в core (`checkPluginTokenBinding`), здесь только
  локализация отказов. Сигнал `plugins: {enabled, mode}` (без списка имён) backend отдаёт в
  публичном `GET /auth/oidc-meta` — для дискавери локального core в гибриде.
- Комбинированные guard'ы `src/auth/guards.ts` (ADR-052/O1): `requireAdminOrScope(...scopes)` — service-key требует scope (`403 SCOPE_REQUIRED`), интерактив — роль ADMIN (нет аутентификации → `401 UNAUTHORIZED`, аутентифицирован без ADMIN → `403 FORBIDDEN`); роуты `/mcp/servers*` PUT/DELETE/test, запись скиллов, чтение user-API. `requireScopeForServiceKey(...scopes)` — service-key требует scope, интерактив без изменений (`POST /mcp/registry`).
- **Единый fail-closed гейт границы `/api/v2/*` (F6, аудит §6.1)** — `src/app.ts`:
  после `attachUser` и `/auth`-роутов, до plugin-bound guard'а, guard'а деградации и
  монтирования роутов висит `app.use('/api/v2/*', createMiddleware(... auth.requireAuth))`.
  Публичные пути — **только** allowlist `PUBLIC_API_V2_PATHS`/`isPublicApiV2Path`
  (**общий с core**: `packages/core/src/server/app/public-routes.ts`; в backend —
  тонкий реэкспорт `src/app/public-routes.ts`, ADR-017/ADR-018 — общая логика HTTP
  живёт в core, и allowlist должен быть один для обеих сборок), строго по
  методу+пути (без wildcard по префиксу):
  `GET /api/v2/health`, `GET /api/v2/meta` (ADR-118 §8),
  `GET /api/v2/i18n/{current,translations/ru,translations/en}`; `OPTIONS` (CORS preflight)
  разрешён явно — CORS-middleware отвечает до гейта. Следствие: новый роутер без guard'а
  анонимным **не станет** (нужна явная запись в allowlist), а проверки аутентификации в
  обработчиках не дублируются (инвариант 16). Порядок middleware
  (`attachUser` → per-key rate limit → гейт → `requirePluginTokenBinding` → guard
  деградации → роуты) сохраняет работу service-key и plugin-bound ключей (ADR-052/ADR-090 Ф7).
  Перепись — `src/app/route-access-census.test.ts`: каждый маршрут `/api/v2/*` без креды →
  `401 UNAUTHORIZED`; все `:param`-маршруты сверяются с явным реестром
  `DECLARED_PARAM_ROUTES` (правило доступа + место реализации) в обе стороны; для каждого —
  «чужой USER на несуществующий id» → не `2xx` и не `500` (допустимые коды — в записи реестра,
  `2xx` допустим только с обоснованием `note`).
- Cookie-сессии — in-memory (`Map`), переживают только процесс; срок — `sessionMaxAgeMinutes` (runtime-настраиваемый через `GET/PUT/DELETE /api/v2/settings/auth`, живой геттер `getSessionMaxAgeMinutes` в `AuthMiddlewareConfig`, `restartRequired:false`).
- Логин/логаут/сессия и **профиль** — под `/auth/*`: `/auth/profile`, `/auth/profile/preferences`, `/auth/profile/avatar`.
- Debug-ключи и `SYNTH_AUTH_DEBUG` описаны в корневом `AGENTS.md` — не дублировать; сами ключи задаёт `buildAuthConfig` в `src/lib/app-config.ts`.
- `requireAdmin`/`requirePermission` читают `c.get('user')`, поэтому сначала должен отработать глобальный `attachUser`.
