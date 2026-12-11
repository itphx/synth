# Keycloak (OIDC) integration

> 🌐 **English** · [Russian](../KEYCLOAK.md)

> ⚠️ RU-версия обновлена 2026-12-12 (**§2.6 «Клиенты инстанса: allowlist `azp`»** —
> `auth.oidc.allowedAzp`/`SYNTH_OIDC_ALLOWED_AZP`, правила проверки (id_token и access_token
> одинаково, отсутствие `azp` — fail-closed), `401` вместо `500`; §3.1/§3.2 — ключ и env;
> §4 — проверка `azp` в токене и новый симптом; §6.5 — пункт чеклиста — **переведено**).

> ⚠️ RU-версия обновлена 2026-11-14 (**§2.5 «Группы → доступ к проектам (ADR-140)»** —
> маппер членства в группах (claim `groups`), allowlist имён в Synth, типовые проблемы;
> §3.1/§3.2 — `auth.oidc.groups` и env `SYNTH_OIDC_GROUPS_CLAIM`/`SYNTH_OIDC_GROUPS_ALLOW`;
> §4 — проверка групп в `id_token` и симптомы — **переведено**). Также переведён
> **§6 «Ограничения и модель безопасности»** (ROPC, MFA/step-up, CSRF, сессии в памяти,
> чеклист прода) — **переведено**.

Operator guide: how to configure Keycloak and which parameters to set in Synth to deploy a
"Synth + Keycloak" combination with correct role issuance. The material is based on a real setup
(realm `synth`, client `synth`, FreeIPA as the user store).

## 1. How Synth works with Keycloak

The backend acts as an OIDC client (confidential, authenticated with `client_secret`). Two sign-in methods are supported:

| Method | Endpoint | When it is used |
|--------|----------|--------------------|
| Authorization Code | `GET /auth/login` → redirect to Keycloak → `GET /auth/callback` | Standard browser flow |
| ROPC (login/password) | `POST /auth/login` (JSON: `username`, `password`) | Sign-in with login/password directly in the UI, without a redirect |

After exchanging the code/password, the backend verifies `id_token` and `access_token` via the provider's JWKS and extracts the roles.

**How roles are extracted** (`packages/backend/src/auth/oidc.ts`):

1. Roles are taken from `realm_access.roles` (realm roles) and `resource_access.<clientId>.roles` (client roles) — from `id_token`;
2. If `id_token` has no roles, they are taken from `access_token`;
3. Roles are normalized to uppercase and filtered against the known list: `ADMIN`, `USER`, `LEAD`, `AUDITOR`;
4. If there are no known roles at all, the user gets the default role `USER`.

Access depends on these roles: `ADMIN` — admin UI sections and admin endpoints, `AUDITOR` — audit and logs,
`LEAD` — dashboard and session/project management, `USER` — regular work.

## 2. Configuring Keycloak

### 2.1 Realm

Create a separate realm (for example `synth`). The issuer identifier for Synth:

```
https://<keycloak-host>/realms/<realm>
```

### 2.2 Client

Create a client with the following parameters:

| Parameter | Value | Why |
|----------|----------|-------|
| Client ID | `synth` | Must match `clientId` in the Synth config |
| Client authentication | **ON** (confidential) | Authentication with `client_secret` |
| Standard flow | **ON** | For `GET /auth/callback` (authorization code) |
| Direct Access Grants | **ON** | For `POST /auth/login` (ROPC) |
| Valid redirect URIs | `https://<synth-host>/auth/callback` | Where Keycloak redirects after sign-in |
| Web origins | `https://<synth-host>` | Allowed CORS origins |

### 2.3 Roles

Create realm roles with exact names: `admin`, `user`, `lead`, `auditor` (lowercase — the backend itself
converts them to `ADMIN/USER/LEAD/AUDITOR`).

> **Important.** Role names must come from the known list. A role like `administrator`, `synth_admin`,
> `admins`, etc. will be **dropped** by the filter, and the user will get `USER`.

You can assign a role directly to a user or through a group (recommended for FreeIPA):

1. A FreeIPA group is synchronized into Keycloak as a group (for example `synth_admins`);
2. In Keycloak: group → **Role mapping** → assign the realm role `admin`;
3. Members of the group get the role automatically (composite role).

To verify: in the Keycloak Admin console, the user's **Role mapping** must show the effective roles.

### 2.4 Client scopes and role mappers — what to watch out for

Roles get into tokens through protocol mappers in client scopes (usually the `roles` scope):
the **realm roles** mapper (`realm_access.roles`) and the **client roles** mapper (`resource_access.<clientId>.roles`).

Both mappers must have the following enabled:

| Mapper option | Value | Effect |
|---------------|----------|--------|
| `id.token.claim` | `true` | Roles get into `id_token` |
| `access.token.claim` | `true` | Roles get into `access_token` |
| `multivalued` | `true` | Roles as an array |

**A typical problem:** if a mapper has `id.token.claim` disabled, the roles are only in `access_token`.
The backend falls back to taking them from `access_token`, but before this behavior (and with `access.token.claim`
disabled) the user always got the `USER` default — admin sections did not appear in the UI, even if the role was assigned correctly.

To check: decode `id_token` (for example at https://jwt.io) — the payload must contain a block:

```json
{
  "realm_access": {
    "roles": ["user", "admin", "..."]
  }
}
```

### 2.5 Groups → project access (ADR-140)

Groups are a **separate axis** from roles. A role (`ADMIN`/`USER`/`LEAD`/`AUDITOR`) is a
global instance right; a group (`synth-devs`, `synth-admins`) is the source of grants
**for a project** ("participants via groups", `group_members`). Roles are filtered by the
list of known ones and upper-cased; groups are **case-sensitive**, the names are matched
exactly.

#### In Keycloak: the group membership mapper

Groups arrive in a separate `groups` claim — it is put there by the **group membership
mapper** (not the role mapper from 2.4). The order: **Realm → Groups** — create the
groups and assign the users; then in the client scope of the `synth` client add a
**Group membership** mapper with these options:

| Mapper option | Value | Effect |
|---------------|----------|--------|
| `Claim name` | `groups` | The claim name (Keycloak's default is `groups`) |
| `id.token.claim` | `true` | Groups get into `id_token` |
| `access.token.claim` | `true` | Groups get into `access_token` |
| `multivalued` | `true` | Groups as an array |
| `Full group path` | `false` | Only the group name (`synth-devs`), not the path (`/synth-devs`) |

> **Mind `Full group path`.** The claim values are exactly what Synth matches against the
> allowlist. With `Full group path: true` the claim will contain `/synth-devs`, and the
> allowlist must contain exactly `/synth-devs`; with `false` — `synth-devs`. A difference
> of one slash means the group does not match.

To check: decode `id_token` — the payload must contain a block:

```json
{
  "groups": ["synth-devs", "synth-admins"]
}
```

#### In Synth: the group name allowlist

Not **all** groups from the claim are accepted — only the ones listed in the allowlist:

```yaml
auth:
  oidc:
    groups:
      claim: groups          # the claim name with the groups (default groups)
      allow:                 # allowlist of group names; empty — no groups
        - synth-devs
        - synth-admins
```

or via env (csv, takes precedence over `config.yaml`):

```bash
SYNTH_OIDC_GROUPS_CLAIM=groups
SYNTH_OIDC_GROUPS_ALLOW=synth-devs,synth-admins
```

**Without an allowlist there are no groups** (fail-closed): "accept everything" is
impossible — a claim from the IdP is not a trusted input, and the list of allowed names is
set by the operator. An empty allowlist → the user has no groups at all → group grants
give no access.

Claim parsing: the name is at the **top level** (nested paths are not parsed), the values
are strings only (whitespace trimmed, deduplicated, the claim order preserved); a missing
claim or a non-array → no groups. Fallback: if `id_token` has no groups, they are taken
from `access_token`.

#### Typical problems

| Symptom | Cause | Solution |
|---------|---------|---------|
| No groups, a group grant gives no access | The group membership mapper is disabled — the `groups` claim is absent from the token | Enable the mapper (see above) and **log in again**: the groups are a snapshot taken at login |
| The group is in the allowlist but does not match | The match is **exact and case-sensitive**: `Synth-Devs` ≠ `synth-devs`; the path `/synth-devs` ≠ `synth-devs` | Bring the allowlist in line with what is actually in the claim (look at `id_token`) |
| Changed the group membership in the IdP — nothing changes | The groups are a **snapshot taken at login** (cookie session), updated only on a repeated login | Log out and log in again; or wait for the cookie session to expire (`auth.sessionMaxAgeMinutes`, default 1440 min = 24 h) |

### 2.6 Instance clients: the `azp` allowlist (audit round 4 §7)

A realm usually has several clients: `synth` (UI/backend), `synth-cli` (the local CLI/core) and,
possibly, applications run by other teams. By default the Keycloak `access_token` carries
`aud: "account"`, i.e. it **does not say which client it was issued to**: without checking `azp`, a
token of the same realm obtained by **another** client authenticated against the Synth API
(`packages/backend/src/auth/oidc.ts`, `verifyToken`/`verifyTokens`).

The check is enabled only by an explicit setting — `auth.oidc.allowedAzp`
(env `SYNTH_OIDC_ALLOWED_AZP`, csv):

| Value | Behaviour |
|----------|-----------|
| empty (default) | **no** `azp` check — the previous behaviour: `iss`/signature/`aud` are verified, `azp` is not |
| a list of clients | the token `azp` must be in the list, otherwise authentication is rejected (`401`) |

Rules:

- the check applies **identically** to `id_token` and `access_token` (and to a bearer token of
  unknown type in `Authorization`);
- **a missing `azp` with a non-empty allowlist → reject** (fail-closed): a token that carries no
  client information does not deserve trust, and falling back to `aud` would not close the finding —
  the attack uses exactly a token with `aud=account`. Keycloak puts `azp` into both the id_token and
  the access_token, so on it this restriction practically never fires; for an IdP that does not emit
  `azp` at all the check is simply not enabled;
- the rejection arrives **through the regular path — `401`** (UI/API — "not authenticated",
  `POST /auth/login` and `GET /auth/callback` — `UNAUTHORIZED`), not `500`;
- `azp` is a **public** `client_id`, so it is allowed in the error text (no token, no secrets).

```yaml
auth:
  oidc:
    allowedAzp: ["synth", "synth-cli"]   # SYNTH_OIDC_ALLOWED_AZP (csv)
```

**Recommendation:** list **all instance clients** — `clientId` (UI/backend) and `cliClientId`
(the local CLI/core; default `synth-cli`) plus the clients of your integrations (scripts, webhooks).
Then a token of a foreign client of the same realm will not get into the API, while sign-in from the
UI and the CLI keeps working. The `azp` check takes nothing away from the `aud` check: `iss`,
signature and `aud` are always verified.

## 3. Synth parameters

### 3.1 config.yaml

```yaml
auth:
  # `Secure` flag of the core (standalone) session cookie: omitted — auto-detected
  # per request (https or `X-Forwarded-Proto: https`); false — deliberate opt-out.
  cookieSecure: true
  # Rate limiter for ROPC sign-in in core (standalone / hybrid sign-in), per client
  # address: `max: 0` disables it. The managed backend has its own limit (5/min).
  loginRateLimit: { max: 10, windowSeconds: 60 }
  oidc:
    enabled: true
    issuer: "https://keycloak.example.com/realms/synth"
    clientId: "synth"
    clientSecret: "<client-secret>"
    redirectUri: "https://synth.example.com/auth/callback"
    cliClientId: "synth-cli"      # public client for the local CLI/core (ROPC/device flow), not a secret
    allowedAzp: ["synth", "synth-cli"]  # allowlist of IdP clients (azp); empty — no check (see 2.6)
    groups:                        # ADR-140: the source of groups for project access
      claim: "groups"              # the claim name with the groups (default groups)
      allow:                       # allowlist of group names; empty — no groups (fail-closed)
        - "synth-devs"
        - "synth-admins"
```

`cliClientId` (default `synth-cli`) — the public client_id that the backend hands to local clients via `GET /auth/oidc-meta` (`cliClientId || 'synth-cli'`, `packages/backend/src/routes/auth.ts`). The local core uses it for the ROPC/device flow in a hybrid connection (see [HYBRID.md](./HYBRID.md)); in Keycloak this is a separate public client with Direct Access Grants enabled (no secret).

The `groups` section is **optional** (old configs without it are valid). Details — in section [2.5](#25-groups--project-access-adr-140) and in [CONFIGURATION.md](./CONFIGURATION.md).

### 3.2 Environment variables

| Variable | Purpose |
|-----------|------------|
| `SYNTH_OIDC_ENABLED` | `true` — enable OIDC |
| `SYNTH_OIDC_ISSUER` | Issuer: `https://<keycloak-host>/realms/<realm>` |
| `SYNTH_OIDC_CLIENT_ID` | Client ID (for example `synth`) |
| `SYNTH_OIDC_CLIENT_SECRET` | Client secret (keep it in secrets, not in the config) |
| `SYNTH_OIDC_REDIRECT_URI` | Redirect URI: `https://<synth-host>/auth/callback` |
| `SYNTH_OIDC_CLI_CLIENT_ID` | Public client_id for the local CLI/core (ROPC/device flow), default `synth-cli` (`packages/backend/src/lib/app-config.ts`) |
| `SYNTH_OIDC_ALLOWED_AZP` | The IdP client (`azp`) allowlist — csv (`synth,synth-cli`); empty — no `azp` check (previous behaviour), non-empty — `azp` must be in the list (see [2.6](#26-instance-clients-the-azp-allowlist-audit-round-4-7)) |
| `SYNTH_OIDC_GROUPS_CLAIM` | The claim name with the groups (ADR-140), default `groups` |
| `SYNTH_COOKIE_SECURE` | `Secure` flag of the core session cookie: `true` — always, `false` — never (opt-out for local http development, logs a single warning). Omitted — auto-detected from the request scheme; takes precedence over `auth.cookieSecure` |
| `SYNTH_OIDC_GROUPS_ALLOW` | The group name allowlist (ADR-140) — csv (`synth-devs,synth-admins`), spaces are trimmed, empty items are dropped; takes precedence over `config.yaml`; **an empty value — no groups** (fail-closed) |

Priority: env vars > config.yaml (see [CONFIGURATION.md](./CONFIGURATION.md)).

### 3.3 Helm deployment (synth-deploy)

```yaml
backend:
  oidc:
    enabled: true
    issuer: "https://keycloak.example.com/realms/synth"
    clientId: "synth"
    redirectUri: "https://synth.example.com/auth/callback"
```

- `clientSecret` is not set in values — it is placed in a SealedSecret as `SYNTH_OIDC_CLIENT_SECRET`;
- if Keycloak is signed by an internal CA, configure trust via the **standard path** — the `security.tls`
  section (`caFile`/`caPem`) or the env var `SYNTH_TLS_CA_FILE` (otherwise the backend cannot verify the JWT
  or reach the issuer):

  ```yaml
  security:
    tls:
      caFile: /etc/synth/tls/ca.crt    # or caPem — the PEM itself; SYNTH_TLS_CA_FILE / SYNTH_TLS_CA_PEM
  ```

  In Helm it is convenient to put the CA in a Secret and mount it (`security.tls.existingSecret` + `caKey`) —
  see `charts/synth/README.md`. `backend.extraEnv.NODE_EXTRA_CA_CERTS` remains only a compatibility channel
  for child processes and is **not** Synth configuration (when `security.tls` is set, Synth installs its own
  global TLS dispatcher and ignores that variable).

## 4. Verification and diagnostics

### Check issuer availability

```bash
curl -s https://<keycloak-host>/realms/synth/.well-known/openid-configuration | jq .issuer
```

### Check that roles get into id_token

```bash
curl -s -X POST "https://<keycloak-host>/realms/synth/protocol/openid-connect/token" \
  --data-urlencode "grant_type=password" \
  --data-urlencode "client_id=synth" \
  --data-urlencode "client_secret=<client-secret>" \
  --data-urlencode "username=<user>" \
  --data-urlencode "password=<password>" \
  --data-urlencode "scope=openid" \
  | jq -r .id_token | cut -d. -f2 | base64 -d 2>/dev/null | jq .
```

The decoded `id_token` must contain `realm_access.roles` with the expected role (`admin`, etc.).

### Check that groups get into id_token

The same command, but look for the `groups` block in the payload:

```json
{
  "groups": ["synth-devs", "synth-admins"]
}
```

The values are matched against the allowlist **exactly and case-sensitively** — compare
them literally (see [2.5](#25-groups--project-access-adr-140)).

### Check `azp` in the token

The same token request, this time looking at the `azp` field of the `access_token` payload:

```bash
curl -s -X POST "https://<keycloak-host>/realms/synth/protocol/openid-connect/token" \
  --data-urlencode "grant_type=password" \
  --data-urlencode "client_id=synth" \
  --data-urlencode "client_secret=<client-secret>" \
  --data-urlencode "username=<user>" \
  --data-urlencode "password=<password>" \
  --data-urlencode "scope=openid" \
  | jq -r .access_token | cut -d. -f2 | base64 -d 2>/dev/null | jq '{azp, aud}'
```

Expected: `{"azp": "synth", "aud": "account"}` — `azp` is the client the token was issued to.
If `azp` in the token is `null`, the `allowedAzp` check must **not** be enabled (it would reject every
token, fail-closed) — see [2.6](#26-instance-clients-the-azp-allowlist-audit-round-4-7).

### Symptoms and causes

| Symptom | Cause | Solution |
|---------|---------|---------|
| All users get `USER`, no admin UI | The role mapper does not include roles in `id_token`/`access_token` | Enable `id.token.claim` and `access.token.claim` on the realm roles / client roles mappers (see 2.4) |
| The role exists in Keycloak, but not in the UI | The role is not named from the known list (`ADMIN/USER/LEAD/AUDITOR`) | Rename the role or add it to `KNOWN_ROLES` |
| The role is assigned, but as a client role to another client | `resource_access.<clientId>` does not match the Synth `clientId` | Assign the role to the `synth` client or assign a realm role |
| No groups, a group grant gives no access | The allowlist is not set (`auth.oidc.groups.allow` / `SYNTH_OIDC_GROUPS_ALLOW`) or the group membership mapper is disabled | Set the allowlist, enable the mapper and log in again (see 2.5) |
| The group is in the allowlist, but did not match | The match is exact and case-sensitive; the path `/synth-devs` ≠ `synth-devs` | Bring the allowlist in line with the values in `id_token` |
| The backend cannot verify the JWT / 401 on sign-in | The backend does not trust the Keycloak CA | Configure `security.tls.caFile`/`caPem` (env `SYNTH_TLS_CA_FILE`, see 3.3) |
| Suddenly every token is rejected (`401`) after enabling `allowedAzp` | The token `azp` is not in the allowlist, or the IdP does not emit `azp` at all (fail-closed) | Compare the `azp` from the token with `auth.oidc.allowedAzp` / `SYNTH_OIDC_ALLOWED_AZP`; if the token has no `azp`, clear the list (the check turns off) — see 2.6 |

## 5. Test environment accounts

- The test account (realm `synth`, role `user`) and the temporary admin account (realm `master`) are in the file
  `secrets/keycloak-accounts.md` at the project root, **outside** the git repository `synth/`.
- The temporary admin account is used for the Keycloak admin API (`admin-cli`) — for example, to diagnose
  roles and mappers.
- The client secret of the `synth` client is in the SealedSecret `synth-secrets` (namespace `synth`, key
  `SYNTH_OIDC_CLIENT_SECRET`).

## 6. Limitations and security model

What the current Synth authentication **really** provides and what it does not. Every statement is tied
to code (`file:line`); missing mechanisms are marked as **debt** — they are a property of the
implementation to consider when choosing a deployment contour, not a misconfiguration.

### 6.1 ROPC: why it exists and what it costs

UI sign-in is login/password, i.e. ROPC (`grant_type=password`) "behind the scenes": the password is
entered into the Synth form and the server performs the token exchange. The UI form has no redirect to
the Keycloak page — there are exactly two ways in: password
(`packages/ui/src/components/auth/LoginForm.tsx:132`) or API key
(`packages/ui/src/components/auth/LoginForm.tsx:134`).

| Contour | Entry point | Who exchanges the password for tokens | Session cookie |
|---------|-------------|----------------------------------------|----------------|
| managed (backend) | `POST /auth/login` (`packages/backend/src/routes/auth.ts:136`) | the backend itself: `grant_type=password` + `client_id`/`client_secret` (`packages/backend/src/auth/oidc.ts:172`, `:175`) | `user_session` (`packages/backend/src/routes/auth.ts:156`) |
| hybrid (core → backend) | `POST /auth/login` on core (`packages/core/src/server/routes/auth.ts:337`) | the core itself: ROPC directly against the IdP token endpoint as the public client `cliClientId` (`packages/core/src/remote/device-flow.ts:375`, `packages/core/src/remote/session.ts:279`) | `synth_session` carrying the server identity (`kind:'server'`, `packages/core/src/server/routes/auth.ts:370`) |

It is enabled in Synth by the `auth.oidc` section (see [3.1](#31-configyaml),
[3.2](#32-environment-variables)) and, on the IdP side, by `Direct Access Grants = ON` on the client
(see [2.2](#22-client)).

**What it costs.**

1. **The IdP never sees interactive steps.** MFA/OTP, step-up, consent, required actions and a forced
   password change live on the Keycloak page — and ROPC has no such page (see 6.2).
2. **The password passes through Synth.** It is never stored: the core keeps only tokens
   (`RemoteCredentials.accessToken`/`refreshToken`, `packages/core/src/remote/session.ts:284`), the
   backend does not retain the password after the exchange, and the log records only the failure fact
   without the request body (`packages/backend/src/routes/auth.ts:161`). But during sign-in the
   password is in process memory and in the request body to the IdP — therefore TLS to Synth is
   mandatory (see 6.5).
3. **IdP policies do not apply.** There is no handling of `acr`/`amr`, `prompt=login` or an OTP step
   (a search across `packages/backend/src` and `packages/core/src` finds neither `acr`, `amr`, `otp`
   nor `step-up`). The IdP failure cause is not distinguished: any ROPC failure → `401` with the
   message "Invalid username or password" (`packages/backend/src/routes/auth.ts:162`, i18n string —
   `packages/backend/src/lib/i18n.ts:204`).

### 6.2 MFA / step-up / service accounts

**MFA and step-up are not supported in the ROPC flow.** Synth has neither an OTP step, nor `acr`/`amr`
verification, nor `prompt=login` (see 6.1, item 3). What a user with a mandatory second factor sees
depends on the IdP policy:

| IdP policy | Sign-in result through Synth |
|------------|------------------------------|
| The direct grant flow contains no OTP authenticator (this is how the default Keycloak flow is built) | Sign-in **succeeds without a second factor** — MFA does not apply to this channel |
| Direct grant requires a second factor / the user has pending required actions | The IdP rejects the request → `401` "Invalid username or password" (the reason is not disclosed) |

If MFA is mandatory, the options are:

- **Turn direct grant off for the clients** (`Direct Access Grants Enabled = off` for `synth` and
  `synth-cli`) — password sign-in in Synth then stops working, and sign-in must go through the
  authorization code flow on the Keycloak side. The `GET /auth/login` → Keycloak redirect exists
  **only in the managed backend** (`packages/backend/src/routes/auth.ts:111`,
  `packages/backend/src/auth/oidc.ts:122`), and the UI form does not use it; the core
  (standalone/hybrid) has no such route at all — only ROPC and device flow
  (`packages/core/src/server/routes/auth.ts:337`, `:385`). **Debt:** UI sign-in through code flow
  (and/or device flow) is not implemented in the current version.
- **Restrict ROPC to the internal contour** (see 6.5) and require MFA at the corporate portal/gateway,
  preventing users from reaching Synth directly.
- **Service accounts do not need MFA:** use a service key (`synth_svc_…`, ADR-052) or an instance API
  key for machine access — they do not go through the IdP.

### 6.3 CSRF: there is no dedicated token

Synth has no CSRF token (double-submit or synchronizer): neither issuance nor verification of such a
value is found in `packages/backend/src` or `packages/core/src`. Protection rests on cookie attributes
and the `state` check:

| Mechanism | Where | What it gives |
|-----------|-------|---------------|
| `HttpOnly` | `packages/backend/src/auth/middleware.ts:352` | JS cannot read the cookie — XSS cannot steal the session |
| `Secure` (default; disabled only by `SYNTH_COOKIE_INSECURE=true`) | `packages/backend/src/auth/middleware.ts:353`, `:17` | the cookie is never sent over http |
| `SameSite=Lax` | `packages/backend/src/auth/middleware.ts:354` | cross-site `POST`/`PATCH`/`DELETE` **do not carry** the cookie → the mutation is unauthenticated |
| CORS allowlist (fail-closed, `credentials: true`) | `packages/backend/src/lib/cors.ts:25`–`:33`, `packages/backend/src/app.ts:309`, `:314` | a foreign origin gets no CORS permission and cannot read the response |
| `state` cookie in the code flow | `packages/backend/src/routes/auth.ts:18`, `:117`, `:171` | CSRF protection specifically for `GET /auth/callback` |

What is missing (do not assume otherwise):

- **There is no `Origin`/`Referer` check on mutating requests.** `Origin` is read only by the CORS
  policy (`packages/backend/src/lib/cors.ts:25`–`:33`, called from `packages/backend/src/app.ts:309`),
  and CORS is response headers: the browser decides, while the request itself still executes on the
  server. What stops an attacker is `SameSite=Lax`
  (the cookie is not sent → the request is anonymous → `401`).
- **There is no `Content-Type: application/json` requirement.** Bodies are read with `c.req.json()`
  falling back to `{}` (`packages/backend/src/routes/auth.ts:144`), so a classic cross-site form POST
  does reach the handler — but without the cookie, hence unauthenticated.

Residual risks with `SameSite=Lax`:

- **same-site ≠ same-origin**: a subdomain of the same registrable domain counts as "the same site",
  so the cookie is sent — a compromised sibling subdomain (or XSS on it) bypasses this barrier;
- clients that do not support `SameSite` treat the attribute as an ordinary cookie — they have no
  barrier at all.

**Debt:** a dedicated CSRF token (plus an `Origin` check on mutations) for a strict contract is not
implemented in the current version.

### 6.4 Where sessions live: process memory (managed) and the cookie itself (standalone)

**Managed backend: sessions live in process memory.** `const sessions = new Map<string, ServerSession>()`
(`packages/backend/src/auth/middleware.ts:77`); a record is created on sign-in (`:321`), deleted on
sign-out (`:343`), and expired ones are reaped by a timer every 5 minutes (`:86`). The `user_session`
cookie carries only a random `crypto.randomUUID()` — a reference to the record (`:322`), no user data.

The consequences are contour limitations, not settings:

| Situation | What happens |
|-----------|--------------|
| Backend restart/redeploy | The records are gone; the user's cookie remains but gets `401` → **everyone is signed out** |
| Several replicas without sticky sessions | The request hits a replica without the record → random `401`; sticky sessions (or a single replica) are required |
| Reducing `auth.sessionMaxAgeMinutes` | Also applies to already issued sessions: the term is both the absolute `expiresAt` and `now - iat` against the **current** TTL (`packages/backend/src/auth/middleware.ts:162`–`:163`) |

**Debt:** there is no distributed session store (Redis/PG) — after a backend restart all sessions start
from scratch. Sign-out (`POST /auth/logout`) deletes the local record
(`packages/backend/src/routes/auth.ts:338`) and **best-effort revokes the IdP refresh token**
(`OidcClient.revokeRefreshToken`, RFC 7009 — `packages/backend/src/auth/oidc.ts`: the request goes to
the `revocation_endpoint` from discovery, errors/ a ~3 s timeout are swallowed and never change the
`204` response; if discovery has no `revocation_endpoint`, it is a silent no-op with a single debug
warning). The refresh token itself lives only in the session record's memory
(`ServerSession.refreshToken`) and is not exposed by any DTO. Session TTL expiry
(`middleware.ts:86`) does **not** perform a network revoke — deliberate (an unreachable IdP would
break sign-out); the token dies by the IdP session timeouts.

**Standalone (core): the cookie is self-contained.** The `synth_session` cookie
(`packages/core/src/auth/local.ts:8`) is an HMAC-SHA256 signed payload `{v:3, kind, [user], iat}`
(`:18`, `:398`–`:404`); the TTL is verified server-side as `iat` against the current
`auth.sessionMaxAgeMinutes` (`:383`–`:385`, default 24 h — `:37`). There is no server-side state, so a
**core restart does not break the session**. Revocation means rotating the signing key (it is the
instance's local API key, `:411`/`:420`) or reducing the TTL: either way everyone is signed out at
once. The standalone cookie's `Secure` flag is **set automatically per request**: https directly
(`c.req.url`) or behind a proxy (`X-Forwarded-Proto: https`) → `Secure`; over http — no flag,
otherwise local sign-in (`http://127.0.0.1:4300`, `http://host:4300`) would lose the cookie
(`packages/core/src/auth/local.ts:113`–`:144`). Explicit control — `auth.cookieSecure` (`config.yaml`)
and the env `SYNTH_COOKIE_SECURE=true|false` (env wins), resolver `resolveCookieSecure`
(`packages/shared/src/config/resolve.ts`); an explicit value overrides auto-detection, and `false` is
a deliberate opt-out with a single log warning (no values). The proxy must forward the original scheme
in `X-Forwarded-Proto`, otherwise the cookie goes out without `Secure`.

### 6.5 What to do in production (checklist)

- **TLS is mandatory.** `Secure` on the managed cookie is on by default; `SYNTH_COOKIE_INSECURE=true`
  is allowed only for local http development and logs a warning
  (`packages/backend/src/auth/middleware.ts:17`, `:126`). The standalone cookie gets `Secure`
  automatically on https requests (including behind a proxy with `X-Forwarded-Proto: https`); you can
  force it with `auth.cookieSecure: true` / `SYNTH_COOKIE_SECURE=true` (see 6.4).
- **ROPC for the internal contour only** (VPN/office network). Public sign-in goes through the IdP
  portal or, once available, code flow (see 6.2).
- **MFA requirement ⇒ `Direct Access Grants = off`** for the `synth` and `synth-cli` clients (see 6.2);
  remember that password sign-in in the UI then stops working until code flow lands in the UI.
- **Restrict the IdP clients.** Set `auth.oidc.allowedAzp` (`SYNTH_OIDC_ALLOWED_AZP`) to the list of
  instance clients (`synth`, `synth-cli`, integration clients) — otherwise a token of the same realm
  issued to **another** client authenticates against the API (`aud` in Keycloak is `account`, see 2.6).
  An empty list — the previous behaviour (no `azp` check).
- **Brute force.** Built-in rate limiters cover both ROPC entries: managed — `POST /auth/login` and
  `POST /auth/spa-login`, 5/min per key (`createRateLimiter(5, 60_000)`,
  `packages/backend/src/routes/auth.ts:136`, `:271`); core (standalone / hybrid sign-in) —
  `POST /auth/login`, **10/min** per client address (`auth.loginRateLimit: {max, windowSeconds}`,
  default 10/60 s, `max: 0` disables; `packages/core/src/server/rate-limit.ts`). Exceeding it yields
  `429 RATE_LIMITED` + `Retry-After`. In core the key is the client socket address; behind a TLS proxy
  without trusted address forwarding all clients share one bucket, so a reverse-proxy limit and
  Brute Force Detection in the realm remain mandatory.
  In managed the key is `authRateLimitKey`: the client socket address plus the **last**
  `X-Forwarded-For` entry (appended by the trusted hop; values injected by the client stay to the left
  and do not affect the key). `Authorization` is **not** part of the key on the sign-in routes: on
  `POST /auth/login` and `POST /auth/spa-login` there is no authentication yet, and a client-controlled
  header would let an attacker bypass the limit by rotating it (verified by probe: eight different
  `Bearer` values in a row never produced `429` before the fix). Other rate-limited routes still key on
  `Authorization`. Direct public access to the backend is excluded by the default bind (loopback
  outside a container), and a perimeter limit stays mandatory anyway.
- **One replica or sticky sessions** for managed (see 6.4), otherwise sessions break on every load
  balancer.
- **A planned restart signs everyone out** (managed). Warn users; standalone is unaffected.
- **"Sign everyone out"** means a backend restart (memory) in managed, or rotating the local API key
  (the cookie signing key) in standalone. Rotating `client_secret` in the IdP does not revoke issued
  sessions.
- **Session TTL** — `auth.sessionMaxAgeMinutes` (integer 1…525600 min, default 1440 = 24 h;
  `packages/shared/src/config/types.ts:459`, `:523`): UI / `GET/PUT/DELETE /api/v2/settings/auth`;
  a reduction also applies to already issued sessions — see [CONFIGURATION.md](./CONFIGURATION.md)
  §"Session lifetime" (in Russian).
- **No secrets in config:** `clientSecret` comes only from the secret store/SealedSecret (see 3.1, 3.3).
