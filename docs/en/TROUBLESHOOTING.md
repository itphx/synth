# Troubleshooting

> 🌐 **English** · [Russian](../TROUBLESHOOTING.md)

> ⚠️ RU-версия обновлена 2026-11-27; **перевод отстаёт** — в EN-файле нет §10
> «Расписания и таймеры молчат после раскатки (K3s/multi-replica)» и §11
> «Исполнитель недоступен: пул числится `ready`, пода нет» (жизненный цикл пулов
> provisioner'а: `draining`-запись не «возрождается», проверка живости с TTL,
> метрики `synth_provisioner_pool_stale_total`/`pool_recreated_total`).

> [!NOTE]
> User-facing troubleshooting lives in the documentation portal:
> https://docs.synth.itphx.ru/help/troubleshooting/. What remains here are
> engineering issues: publishing, CI, `dev.sh`, the WS fix.

Verified symptoms, causes and solutions from real experience. If your problem is not described here, check the logs (`tmp/*.log`) and open an issue.

## 1. GitVerse npm: 403 "no permission" when publishing `@itphx/synth`

**Symptom:** publishing `@itphx/synth` to `https://gitverse.ru/api/packages/itphx/npm/` fails with 403 "no permission", while the other six packages (seven in total) publish fine.

**Cause (a historical case, early 0.x — before the package rename in 0.2.0):** `packages/synth/package.json` used to carry the `repository` field (`{"type": "git", "url": "https://gitverse.ru/itphx/synth"}`). When linking a package to a repository by `repository.url`, GitVerse checks permissions and returns 403 — so `@itphx/synth` was not published while the other packages went through.

**Solution (at the time):** remove the `repository` field from `package.json` — the other packages no longer had it. Verification: publishing with `repository` → 403, without `repository` → 200.

**Now:** the field is absent in **all 8 packages** — do not add it back (see [PUBLISHING.md](./PUBLISHING.md) → "Important: the `repository` field in package.json"). The same symptom (403/404 on publish) comes back if the field reappears.

## 2. npm unpublish: 403 "Granular access tokens that bypass two-factor authentication may not perform this action"

**Symptom:** an attempt to remove a published version via `npm unpublish` is rejected with 403.

**Cause:** the npm 2026 policy — GAT tokens with `bypass 2FA` can no longer perform unpublish (see [changelog](https://github.blog/changelog/2026-07-08-npm-install-time-security-and-gat-bypass2fa-deprecation/)).

**Solution:** instead of deleting, use deprecate — consumers will see a warning on install:

```bash
npm deprecate @itphx/synth@<version> "Use a newer version"
```

## 3. A Docker image does not pull from the registry

**Symptom:** `docker pull git.itphx.ru/itphx/synth:<version>` fails with `MANIFEST_UNKNOWN`/404, a resolution error or 401.

**Cause:** images are published only to the Gitea registry `git.itphx.ru/itphx`, with versioned tags (`latest` does not exist). A tag without a version, a non-existent version or an outdated address (`gitverse.ru`, `registry.gitverse.ru` — no longer used for images) gives 404. A 401 means stale or foreign credentials in `DOCKER_CONFIG`.

**Solution:** use `git.itphx.ru/itphx/synth:<version>`. The registry is **public**: pulls are anonymous, no `docker login` is needed (credentials are required only for push).

## 4. `dev.sh` does not survive in the background/CI (it kills its children)

**Symptom:** `./scripts/dev.sh` launched from a bash tool/CI script exits immediately or kills its child processes; `trap cleanup` fires unexpectedly.

**Cause:** `dev.sh` is tied to the controlling terminal and, when the parent session exits, terminates the process group (`kill -TERM -$pgid`). Background operation is not a supported mode.

**Solution:** start the services directly with package commands via `setsid`:

```bash
setsid pnpm --filter @itphx/synth-backend dev > tmp/backend.log 2>&1 &
setsid pnpm --filter @itphx/synth-ui dev > tmp/ui.log 2>&1 &
```

## 5. WS `/ws/events` and cookie login (standalone) — fixed

**Before (outdated limitation):** in standalone mode (`synth serve`) the `/ws/events` WebSocket did not connect after logging in through the UI: the upgrade handler accepted only `Authorization: Bearer <api-key>` and did not read the cookie session.

**Now:** the upgrade handler in `packages/core/src/server/app.ts` (the `server.on('upgrade')` method for `/ws/events`) accepts both a valid Bearer API key (CLI/API clients) and a cookie session via `auth.getCurrentUser` — the browser UI connects by cookie without a separate header. The issue is closed.

## 6. 403 "Permission denied" for protected paths

**Symptom:** the agent cannot read/modify a file it should have access to; the response contains `Permission denied` with text from the system context file.

**Cause:** protected-path protection is active (`packages/core/src/engine/security/protected-paths.ts`): the system list `definitions/protected-paths.json` plus an override policy (the `GET/PUT/DELETE /api/v2/settings/protected-paths` route, `packages/core/src/server/routes/settings.ts`). Protection is on by default (`security.protectedPaths.enabled: true`). The check runs for all file tools and shell commands; the hard deny is above `permission.rules`.

**Solution:** configure the protected-paths policy:

- **Via the API** (if available): `GET/PUT/DELETE /api/v2/settings/protected-paths` — an override of the form `{version: 1, add: [...], remove: [...]}`
- **Via a file:** `{dataDir}/security/protected-paths.json` (add/remove format, version: 1)
- **Disable protection:** the `security.protectedPaths.enabled` toggle in the UI "Security" section or `false` in `config.yaml`

## 7. TLS/certificates (outgoing connections and PostgreSQL)

The single source of TLS/CA trust in Synth is the `security.tls` section (ADR-099). All outgoing connections (LLM providers, MCP, webhooks, hybrid, OIDC/JWKS, icon/update fetching, `web_fetch`) and TLS to PostgreSQL take their CA/client certificates from there. The process base trust is **Node's bundled roots + the OS system store + `NODE_EXTRA_CA_CERTS`**; `security.tls` **extends** it.

### Hybrid: "Server unavailable: could not fetch OIDC parameters (…)"

**Symptom:** a connection to an external/test instance fails and the UI/CLI shows this message even though `curl` to the same address returns 200. The end of the message carries the cause code (e.g. `: SELF_SIGNED_CERT_IN_CHAIN — TLS: …`), and the `synth serve` log has a line prefixed with `[hybrid]`.

**Cause:** by default Node trusts **only its bundled roots**, not the OS system store. An internal CA (`ITPHX SRV CA` and similar) or a Let's Encrypt root is present in the system but not in Node's bundled set — `fetch` fails with `SELF_SIGNED_CERT_IN_CHAIN`/`UNABLE_TO_GET_ISSUER_CERT_LOCALLY`. Synth merges Node's bundled roots + the OS system store + the `security.tls` CA; `caFile`/`caPem` **extend** that trust instead of replacing it (replacing it would cut off public sites).

**Solution:**

- upgrade Node to **≥ 22.19** (the `tls.getCACertificates` API); on older Node, Linux picks up the first readable system bundle (`SSL_CERT_FILE`, `/etc/ssl/certs/ca-certificates.crt`, …), while macOS/Windows require an explicit CA via `security.tls`;
- or add the CA explicitly: UI "Settings → Network → Trusted CA (TLS)" (`{dataDir}/security-tls.json`) or `security.tls.caFile`/`caPem`; applied after a restart;
- reading the cause code: TLS — `SELF_SIGNED_CERT_IN_CHAIN`, `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `CERT_HAS_EXPIRED`, `ERR_TLS_CERT_ALTNAME_INVALID`, `ERR_SSL_*` (check the CA and the host name); DNS — `ENOTFOUND`/`EAI_AGAIN`; connection refused — `ECONNREFUSED` (network/firewall/port); timeout — `ETIMEDOUT`/`UND_ERR_CONNECT_TIMEOUT`.

### `self-signed certificate in certificate chain` / `DEPTH_ZERO_SELF_SIGNED_CERT`

**Symptom:** a request to an LLM/MCP/OIDC/webhook fails with a certificate verification error (`self-signed certificate in certificate chain`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `unable to verify the first certificate`).

**Cause:** the server (corporate proxy/gateway, self-hosted IdP) is signed by an internal CA that is not in the system trust store, and `security.tls` is not set.

**Solution:** provide the trusted CA (the git channel requires a file):

```yaml
security:
  tls:
    caFile: /etc/synth/tls/ca.crt      # or caPem — the PEM itself (mutually exclusive with caFile)
```

or the env var `SYNTH_TLS_CA_FILE=/etc/synth/tls/ca.crt` (`caPem` — `SYNTH_TLS_CA_PEM`). For mTLS add `certFile`/`keyFile` (`SYNTH_TLS_CERT_FILE`/`SYNTH_TLS_KEY_FILE`). A broken/missing file is fail-closed (a clear error at startup, not a silent fallback).

**About `NODE_EXTRA_CA_CERTS`:** the variable is now part of the **base** trust set (`getCACertificates('extra')` on Node ≥ 22.19, otherwise the file is read directly), but it remains only a compatibility channel for child processes and is **not** Synth configuration: set your CA via `security.tls` (or the UI), and it will extend the system set.

### `The server does not support SSL connections`

**Symptom:** the PostgreSQL driver fails at startup with `The server does not support SSL connections`.

**Cause:** `storage.postgres.sslmode` (`require`/`verify-full`) is set, but the DB server does not support TLS (or `pg_hba.conf` does not allow it).

**Solution:** enable TLS on the DB server or drop `sslmode` (or `sslmode: disable`) — but note that `disable` also turns off certificate verification.

### "TLS parameters in DSN are forbidden (found: …)"

**Symptom:** the driver rejects `storage.postgres.dsn` with a message about forbidden TLS parameters.

**Cause:** the DSN contains `sslmode`/`sslrootcert`/`sslcert`/`sslkey`/… — `pg` overlays the DSN on top of the config (`Object.assign`) and silently overrides the `ssl` options (up to disabling TLS), so they are forbidden.

**Solution:** remove the TLS parameters from the DSN and set them where they belong:

```yaml
storage:
  postgres:
    dsn: postgres://synth@db.internal:5432/synth   # no ?sslmode=…
    sslmode: verify-full                             # disable | require | verify-full
security:
  tls:
    caFile: /etc/synth/tls/ca.crt                    # CA for verify-full
```

### git-over-https problems (clone/fetch with a corporate CA)

**Symptom:** `project_repo_clone`/`git fetch` over https fails with a certificate verification error.

**Cause:** git does not trust the server CA. The env channel (`GIT_SSL_CAINFO`) is unavailable: `git-service.ts` sanitizes the environment (`sanitizeGitEnv`/`allowEnvironment`).

**Solution:** provide the CA **as a file** via `security.tls.caFile` — the git channel passes it per call (`git -c http.sslCAInfo=<path>`). `caPem` (a PEM without a file) is unavailable to the git channel — a `caFile` is required.

## 8. Executor unavailable (split topology)

**Symptoms:**

- the control plane (backend) does not start: the log shows `remote execution is unavailable: …` or `исполнитель недоступен: fetch failed`; or agent commands fail with `EUNREACHABLE`;
- `docker compose --profile split up` — the backend restarts, `synth-executor` does not start: `[executor] обязательная переменная SYNTH_EXECUTOR_TOKEN не задана — исполнитель не стартует (fail-closed)`;
- the executor is alive, but commands fail with `EWORKSPACE` / `cwd_outside_workspace`.

**Diagnostics (in order):**

1. **Is the executor alive and what does it report about itself:**

   ```bash
   docker compose --profile split exec synth-executor wget -qO- http://127.0.0.1:5100/health
   docker compose --profile split exec synth-executor wget -qO- \
     --header="Authorization: Bearer $SYNTH_EXECUTOR_TOKEN" http://127.0.0.1:5100/capabilities
   ```

   `/capabilities` returns the protocol version and the toolchain content (`git`, `rg`, `python3`) — it shows which executor image is running.

2. **The token.** Without a valid bearer token the executor answers `401` (that is normal). Check the "file ↔ value" pair:

   ```bash
   # the value the executor sees (must match the file content)
   docker compose --profile split exec synth-executor printenv SYNTH_EXECUTOR_TOKEN
   # the file the control plane reads
   docker compose --profile split exec synth-backend-split cat /etc/synth/executor/token
   ```

   The values must match character by character. The control plane reads the token **only from the file** (`SYNTH_EXECUTION_TOKEN` is a path, not a value; invariant 13).

3. **Mode and address.** `SYNTH_EXECUTION_MODE=remote` is a startup switch (invariant 24): changing the mode requires a process restart, not a runtime setting. `SYNTH_EXECUTION_REMOTE_URL` must point at the **executor** address (`http://synth-executor:5100` in compose, `http://<pod>:5100` in K3s), not at the control plane.

4. **The token file exists.** If `.executor-token` was not created, Docker created a **directory** in its place — the control plane reads it as a file and fails. Check: `docker compose --profile split exec synth-backend-split ls -l /etc/synth/executor/token` (a regular file is expected).

5. **The workspace must match.** The control plane and the executor must use the same workspace path (`/var/synth/data/workspaces` in both). Otherwise `cwd` does not fall inside the executor workspace → `EWORKSPACE`.

6. **Behaviour when unavailable.** By default `SYNTH_EXECUTION_FAIL_MODE=fail` — the command is **not** executed locally (fail-closed). `inline-fallback` is a deliberate escape hatch (the command goes to the control plane); it should not be enabled in a managed deployment.

**End-to-end check:** `./scripts/e2e-executor.sh` starts a real control plane and a real executor and verifies the routing, the fail-closed behaviour and the 401 — see [DEVELOPMENT.md](./DEVELOPMENT.md#end-to-end-test-control-plane--executor).

## 9. 413 when uploading an attachment

`413 PAYLOAD_TOO_LARGE` (or `Request Entity Too Large`) on a file/attachment upload means the
**smallest** limit on the request path fired. Check in order:

1. **Application** — `attachments.maxBytesPerFile` (default 100 MiB) and `maxBytesPerSession`
   (1 GiB): `config.yaml`, env `SYNTH_ATTACHMENTS_MAX_BYTES_PER_FILE`, runtime
   `/api/v2/settings/attachments` (UI "Attachments"). Exceeding them gives a `413` with a JSON body
   and `error.details.maxBytesPerFile` (the effective limit) — i.e. the backend answered. The UI
   takes the effective server-side limit from `GET /api/v2/meta` (field `attachments.maxBytesPerFile`):
   if it differs from the value set in the UI, the value is pinned by env/deployment and a runtime
   setting cannot override it.
2. **nginx in the UI pod** — `client_max_body_size` is **computed** by the image entrypoint script
   (`docker/ui-entrypoint.d/15-synth-body-size.envsh`) from `SYNTH_ATTACHMENTS_MAX_BYTES_PER_FILE` and
   `SYNTH_MAX_UPLOAD_BYTES`: `max(…, 100 MiB) + 1 MiB` (`101m` at 100 MiB). An explicit
   `SYNTH_NGINX_CLIENT_MAX_BODY_SIZE` (Helm — `ui.clientMaxBodySize`) is an override. The symptom in
   the log is `client intended to send too large body`. Check: `kubectl -n <ns> logs deploy/synth-ui`.
   nginx reads the value at startup ⇒ a limit/override change requires a UI pod restart/redeploy.
3. **Ingress** — nginx-ingress: annotation `nginx.ingress.kubernetes.io/proxy-body-size` (the chart
   sets the **same computed value** — `101m` by default; override — `ui.clientMaxBodySize` /
   `ingress.annotations`); Traefik has no body limit — look for another proxy.
4. **External Apache2** — `LimitRequestBody` (default `0` — no limit) and, with `mod_security`
   enabled, `SecRequestBodyLimit` (its default 12.5 MB cuts uploads) / `SecRequestBodyNoFilesLimit`.
   A ready-made config block — [CONFIGURATION.md](./CONFIGURATION.md#upload-limits-and-the-reverse-proxy).

Checking without the browser:

```bash
# use your host/token; a ~100 MB file
head -c 104857600 /dev/urandom > /tmp/big.bin
curl -sS -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $TOKEN" \
  -F file=@/tmp/big.bin -F path=uploads/big.bin -F project_id=<id> \
  "https://<host>/api/v2/fs/upload"
```

- `201`/`200` — the limits are sufficient; `413` — check **who** answered (a JSON body from the
  backend vs HTML from nginx/Apache) and raise that level.
- The transport limit must be **at least** the application limit plus headroom for the multipart
  envelope.

## Where to look at the logs

| Service | Log |
|--------|-----|
| backend | `tmp/backend.log` |
| UI | `tmp/ui.log` |
| core standalone | `tmp/core.log` |
| LLM Gateway audit | `{dataDir}/audit/llm-gateway.jsonl` |
