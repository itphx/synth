# Synth plugins: the author's guide

> 🌐 **English** · [Russian](../PLUGINS.md)

> **Purpose:** a practical path "from zero to a working plugin" — what a plugin is, how the bundle
> and the manifest are laid out, how the three extension points work, and how to install, verify and
> publish an extension.
> **Audience:** plugin authors (external developers, or Synth developers writing an extension).
> **Canonical:** ADR-090 (Extension API v1) — the trust model, manifest, wire protocol, install/update
> flow and RBAC; plugin distribution and updates (the registry, trust by registry,
> `outdated`/`update --all`, the image built from the registry) — ADR-161
> (`docs/arch_decisions/adr-161-plugin-distribution-updates.md`). The decision record itself stays in
> Russian; see the documentation repository.
> This guide covers the same ground from the author's side: no internal rationale, only verifiable
> examples.
> **Status:** the plugin layer has been accepted as a decision (ADR-090, phases F0–F7 and deferred items
> D1–D3). Execution of plugin code is **disabled by default** (`plugins.executionEnabled: false`) —
> this is a deliberate default, not "plugins do not work".
> **Related documents:** HTTP surface — [API_V2.md](./API_V2.md) §5.36; operations — the "Plugins"
> section of the maintenance runbook (`docs/MAINTENANCE.md`, Russian); configuration keys —
> [CONFIGURATION.md](./CONFIGURATION.md) §"Plugins (`plugins.*`)"; pipelines and extension packs —
> `docs/PIPELINES.md` (Russian).

---

## Contents

1. [What is a plugin](#1-what-is-a-plugin)
2. [Quick start](#2-quick-start)
3. [`synth.pack` manifest reference](#3-synthpack-manifest-reference)
4. [Extension points](#4-extension-points)
5. [Two execution modes](#5-two-execution-modes)
6. [Bundle rules (bundle-only)](#6-bundle-rules-bundle-only)
7. [Trust and install policy](#7-trust-and-install-policy)
8. [Testing a plugin](#8-testing-a-plugin)
9. [Installation and updates](#9-installation-and-updates)
10. [A plugin in hybrid mode](#10-a-plugin-in-hybrid-mode)
11. [Contract versioning](#11-contract-versioning)
12. [Error reference](#12-error-reference)
13. [Publishing](#13-publishing)
14. [Author checklist](#14-author-checklist)

---

## 1. What is a plugin

A **plugin** is code that Synth itself executes, plugged into three ready-made seams of the core:

| Point | What the plugin contributes | Where it applies | What the plugin sees |
|---|---|---|---|
| `promptBlocks` | a system prompt block | prompt assembly (every turn) | a narrow turn context: session, agent, language, project, mode, the question text |
| `llmFilters` | an LLM call filter | the LLM gateway (`pre_request` / `post_response` / `embedding`) | request/response/embedding texts |
| `tools` | a tool for the model | the Tool Use loop, the permission layer | the call arguments and turn identifiers |

This is **not** a runtime and not "your own agent": a plugin does not start new loops, does not pick
the model and does not rewrite role prompts. It contributes exactly three kinds of contributions —
and they land in the existing subsystems (`SystemPromptComposer`, `GatewayProvider`, `ToolRegistry`).

### 1.1. What a plugin can do

- add a block to the system prompt (tiers `context`/`volatile`), including retrieval against the
  current question;
- observe LLM calls and — with sufficient trust — block them (`pre_request`, `embedding`) or redact
  embedding texts;
- register a tool that the model sees on par with the built-in ones (but under its own namespace and
  through the permission layer);
- use the instance memory service (`facade.memory`) — facts and indexes **within its own
  namespace** (§4.5);
- get embeddings through the gateway (`facade.embed`) — with the same guards, rate limit and
  audit as ordinary LLM calls (§4.6);
- read its own settings (`facade.getSettings`) — the record of its own plugin in `plugins.json`
  (§4.7); the user writes them through `PUT /api/v2/plugins/:name/settings`, the form schema is
  `provides.settings` (§3.3);
- obfuscate/deobfuscate session secrets (`facade.secrets`, §4.8) — so as not to store a secret in
  memory and to substitute a value for external I/O;
- declare itself a **memory provider** (`provides.memory`, §3.2) and declare instance pipeline
  templates (`provides.pipelines`, §3.4).

### 1.2. What a plugin cannot do

| Restriction | Why |
|---|---|
| change the model, the role prompt or prompt templates | that is not an extension point; the model is a session/instance setting |
| bypass the permission layer (`plan`/`act`/`yolo`, `allow`/`deny`/`ask`) | ADR-025/ADR-029; a plugin tool is an ordinary tool with capabilities |
| read or overwrite the memory of another plugin | the host imposes the namespace (`plugin:<plugin name>`); foreign records look "not found" (§4.5) |
| bypass the LLM gateway, its guards, rate limit and audit | ADR-036 |
| read files/secrets "directly", bypassing permissions and the API | secrets are never handed to a plugin; the filesystem is reachable only through tools and the permission layer |
| write into `$SYNTH_DATA_DIR` bypassing the storage layer | ADR-096 |
| remove or replace built-in handlers, built-in/management plugins | the `builtin` policy in `HookBus`, `plugin.managed_readonly` |
| add its own metrics/labels | the observability contract of ADR-094 |
| claim trust above the actual trust | trust is resolved by the source (registry/CLI/deploy), not by the manifest |
| pull npm dependencies at runtime | bundle-only: neither `node_modules` nor `npm install` ever appears |

### 1.3. Trust boundaries

An `inline` plugin runs **inside the core process**: technically it sees the Node API of the process.
There is no isolation — trust, the static scanner, the install policy and the trust floor (§7) form
the boundary. If that is unacceptable for your scenario, use `out-of-process` (§5): there only
serializable DTOs cross the boundary.

> **Important note on the available points.** In Extension API v1 the facade exposes **only**
> `promptBlocks`, `llmFilters` and `tools`. The other points from the ADR-090 table (hooks, providers,
> routes, commands, skills, agents, mcp, events, schedules, settings, UI slot) are **not exported**
> in v1 — a plugin cannot register for them.
>
> Separate from the registration points, the facade exposes **services**, not new contributions:
> the memory service `facade.memory` (§4.5), the embeddings `facade.embed` (§4.6) and the
> plugin's own settings `facade.getSettings` (§4.7).

---

## 2. Quick start

### 2.1. Requirements

- a Synth version that falls into the manifest's `host` range (in the example — `>=0.13.0 <0.14.0`);
- Node.js 20+ to build the bundle;
- an ESM bundle (CommonJS and TypeScript sources are not loaded: the entry point is `.js`/`.mjs`).

**The `host` range must cover the Synth version the plugin is deployed on.** The check runs
already on installation/update (fail-closed, before the lock write; ADR-161) and is repeated on
activation (`checkExtensionCompatibility`): if the range does not cover it, the
installation/activation is rejected with `plugin.host_mismatch` and the plugin does not reach the
lock (or disappears from the instance **silently** if the record was already there: the backend log
only shows `[plugins] активировано: 0, отклонено: 1`, the journal shows `action=activate,
outcome=rejected`; the plugin's tools and prompt blocks simply stop existing). The same check of
the contracts (`contracts`) runs on installation/update, not only on activation. That is why in-tree
plugins (the ones living in this repository) are checked by the `pnpm plugins:check` gate
(`scripts/plugin-host-check.mjs`, also wired into CI): the gate
compares the `host` of every `synth.pack` — including legacy `docker/plugins/*` layouts if they
exist — with the Synth version, and also checks `synth.pack.version === package.json.version`
(the `version_mismatch` code — the plugin version is independent, ADR-161), and fails if the range
does not cover the version or the versions diverge. Practical consequence: **the lower bound is
raised together with dropping support for older versions**, while in-tree plugins keep **no upper
bound** (`"\>=0.14.3"` in `synth-memory`): compatibility is held by the semver gate of the contracts
(`contracts`) and by the installation check, and a closed minor range requires a manual bump on
every release where a single missed PR silently kills the plugin again — exactly what happened on
0.14. For **third-party** plugins a closed range (`>=0.14.0 <0.15.0`) remains the rule: the author
has no gate in CI, and a refusal on installation is better than silently running on an incompatible
host.

### 2.2. Bundle layout

```text
my-plugin/
├── synth.pack          # manifest (kind: plugin)
├── package.json        # an ordinary npm manifest (not the canonical extension manifest)
├── src/index.ts        # source
└── dist/index.js       # built ESM bundle (this is what Synth loads)
```

`package.json` is only used for the build; Synth reads **`synth.pack`**.

### 2.3. The `synth.pack` manifest (full example)

```json
{
  "name": "my-plugin",
  "version": "0.1.0",
  "kind": "plugin",
  "description": "Example plugin: a notes block, a DLP filter for requests and a notes search tool",
  "host": ">=0.13.0 <0.14.0",
  "contracts": {
    "extensionApi": "^1",
    "promptBlocks": "^1",
    "llmFilters": "^1"
  },
  "mode": "inline",
  "provides": {
    "tools": ["notes_search"],
    "promptBlocks": [
      {
        "key": "plugin.my-plugin.notes",
        "tier": "context",
        "order": 120,
        "title": "Project notes"
      }
    ],
    "llmFilters": [
      {
        "id": "plugin:my-plugin:dlp",
        "phase": "pre_request",
        "failMode": "closed",
        "timeoutMs": 200
      }
    ]
  },
  "permissions": { "network": [], "secrets": [], "tools": [], "hooks": [] },
  "trust": { "level": "community", "source": "local" }
}
```

The minimum for activation: `name`, `version`, `kind: "plugin"`, `description`, `provides` with at
least one contribution. `host` and `contracts` are strongly recommended: without them the semver gate
does not check compatibility, and the plugin may "silently" activate on an incompatible host.

> **Footnote on `host` in the example.** The range `>=0.13.0 <0.14.0` illustrates the shape for a
> **third-party** plugin: there the upper bound is raised on every major/minor Synth release the
> plugin was verified on (see §2.1 — otherwise activation is rejected with `plugin.host_mismatch`).
> In-tree plugins of this repository do not close the range (`>=0.12.0`), and their lower bound is
> checked by the `pnpm plugins:check` gate.

### 2.3.1. Names: vendor, domain, tool

The plugin name is not an arbitrary string: the tool namespace is derived from it, and therefore so
is what the model sees. The rule (mandatory for in-tree plugins, recommended for third-party ones):

| What | Rule | Example |
|---|---|---|
| plugin name (`synth.pack.name`) | `<vendor>-<domain>`: the **vendor is mandatory** | `synth-memory` |
| tool namespace | `slug(plugin name)` = `<vendor>_<domain>` | `synth_memory` |
| full tool name | `plugin_<vendor>_<domain>_<tool>` | `plugin_synth_memory_search` |
| local name (`provides.tools[]`) | no vendor and no repeated domain: a verb or a group; compound names are allowed | `search`, `write`, `graph`, `index_rebuild` |

Forbidden:

- `plugin_` inside a local name (otherwise the `provides` check is ambiguous);
- consecutive identical tokens in the full name (`plugin_plugin_…`, `…_memory_memory_…`) — these are
  duplicates that lengthen the name without distinguishing anything;
- the vendor inside a local name (`synth_search` in the `synth-memory` plugin) — the vendor is
  already in the namespace.

Why the vendor is mandatory: the tool registry is shared by all plugins of an instance, and the name
must show **whose** code it is. Why the domain is not repeated in the tool: in the `synth-memory`
plugin every tool is about memory, and repeating the domain yields
`plugin_synth_memory_memory_search` (40 characters instead of 26).

Check: `pnpm plugins:check` (`scripts/plugin-host-check.mjs`) verifies the `host` range and the name
shape of in-tree manifests; `provides.tools[]` ↔ actual registrations are checked by the host on
activation (`plugin.provides_mismatch`).

### 2.4. Plugin code (full example)

```typescript
// src/index.ts
import { z } from 'zod';
import type { LlmCallFilter, PromptBlockProvider } from '@itphx/synth-shared';
import type { PluginFacade } from '@itphx/synth-core';

/** The plugin's own local reference (in a real plugin — your data source). */
const NOTES: Record<string, string> = {
  'release': 'Release 0.12.0: the plugin layer is complete (F0–F6).',
  'encryption': 'At-rest secrets — AES-256-GCM, the master key lives in secrets/master.key.',
};

/** The `promptBlocks` point: a context block that depends on the turn's question. */
const notesBlock: PromptBlockProvider = {
  key: 'plugin.my-plugin.notes',
  tier: 'context',
  order: 120,
  title: 'Project notes',
  load(ctx) {
    const query = ctx.query?.trim().toLowerCase();
    if (!query) return null; // no turn question (subagent/pipeline step) — the block stays empty
    const hit = Object.entries(NOTES).find(([topic]) => query.includes(topic));
    return hit ? `Note on the topic "${hit[0]}": ${hit[1]}` : null;
  },
};

/** The `tools` point: a tool for the model (local name — no namespace). */
const searchTool: Parameters<PluginFacade['registerTool']>[0] = {
  name: 'notes_search',
  description: 'Searches the plugin local reference for a note by keyword.',
  // `parameters` — a zod schema: the host validates the arguments against it before the call.
  parameters: z.object({ query: z.string().min(1) }),
  // `jsonSchema` — what the model will see. Set it explicitly: the schema is converted by
  // the host, and your copy of zod may be a different version (see §4.3).
  jsonSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Keyword' },
    },
    required: ['query'],
  },
  capabilities: ['search'],
  async execute(params) {
    // The arguments have already passed the `parameters` validation; narrow the type explicitly.
    const { query } = params as { query: string };
    const q = query.toLowerCase();
    const rows = Object.entries(NOTES).filter(
      ([topic, text]) => topic.includes(q) || text.toLowerCase().includes(q),
    );
    if (rows.length === 0) return { content: `Nothing found for "${query}".` };
    return { content: rows.map(([topic, text]) => `- ${topic}: ${text}`).join('\n') };
  },
};

/** The `llmFilters` point: a DLP check of the request. Veto — only with trust >= `trusted`. */
const dlpFilter: LlmCallFilter = {
  id: 'plugin:my-plugin:dlp',
  phase: 'pre_request',
  failMode: 'closed',
  timeoutMs: 200,
  inspect(input) {
    const text = [
      input.systemPrompt ?? '',
      ...(input.messages ?? []).map((message) => message.content),
    ].join('\n');
    if (/AKIA[0-9A-Z]{16}/.test(text)) {
      return { verdict: 'deny', code: 'aws_key', reason: 'an AWS access key was found in the request' };
    }
    return { verdict: 'allow' };
  },
};

/** The entry point: the host calls `apply(facade)` after `import()`. */
export function apply(facade: PluginFacade): void {
  facade.registerPromptBlock(notesBlock);
  facade.registerLlmFilter(dlpFilter);
  facade.registerTool(searchTool);
}
```

`package.json` for the build:

```json
{
  "name": "my-plugin",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "peerDependencies": {
    "@itphx/synth-shared": "^0.12.0",
    "@itphx/synth-core": "^0.12.0"
  },
  "devDependencies": {
    "esbuild": "^0.25.0",
    "typescript": "^5.7.0",
    "zod": "^3.24.0"
  },
  "scripts": {
    "build": "esbuild src/index.ts --bundle --format=esm --platform=node --target=node20 --outfile=dist/index.js"
  }
}
```

Both `@itphx/*` packages here are **for types only** (`import type`): such imports are erased during
the build, so not a single reference to the host packages survives in the bundle. `zod` is inlined
into the bundle — that is fine and matches bundle-only (§6).

### 2.5. Installation and activation

```bash
# 1. Dry run: manifest + scanner verdict + findings + content-hash (writes nothing)
synth plugin scan ./my-plugin

# 2. Install. The default trust is `community`, while the instance trust floor is `trusted`,
#    so a local plugin is installed with an explicit --trust trusted.
synth plugin install ./my-plugin --trust trusted

# 3. Verify the activation pipeline in the one-shot CLI process
synth plugin enable my-plugin

# 4. List what is installed and its activation status
synth plugin list
```

Two clarifications that save an hour of debugging:

- **The CLI is an offline tool.** `install` writes the instance files and `plugins.lock.json`, but it
  does not switch the live process; `enable`/`disable` verify the activation pipeline in the CLI
  process and **also do not switch** the running instance (the instance-restart invariant from the
  root `AGENTS.md`). Changes take effect after the instance is restarted (`./scripts/dev.sh`,
  `synth serve`, a pod restart).
- **Execution of the code must be enabled.** While `plugins.executionEnabled: false` (the default),
  activation stops at the `import` step with the code `plugin.execution_disabled`. Turn the key on in
  `config.yaml` (or via `PUT /api/v2/settings/plugins`) **and restart** the instance.

For a **live** instance, activation is done over HTTP/UI: `POST /api/v2/plugins/:name/enable`
(or the "Enable" toggle in the admin "Plugins" section). Installation through the API is a
runtime installation: it requires `plugins.runtimeInstall: allow` (default `deny`) and the `ADMIN`
role.

### 2.6. Verifying the result

1. **The block in the prompt.** Open a session, send a message containing the word "release" and ask
   for the prompt composition:

   ```bash
   curl -s http://localhost:5000/api/v2/sessions/<sessionId>/prompt \
     -H 'Authorization: Bearer admin-key-123' | jq '.manifest.entries[] | select(.key=="plugin.my-plugin.notes")'
   ```

   Expected: an entry with `tier: "context"`, `source: "system"`, `provenance: "plugin:my-plugin"`,
   `status: "loaded"` (or `"empty"`, if the question contains no topic from the reference).

2. **The tool.** In the same turn ask the agent: "find the note about the release using the
   `plugin_my_plugin_notes_search` tool". The full name is `plugin_<namespace>_<local name>`, where
   the namespace is derived from the plugin name (`my-plugin` → `my_plugin`); `provides.tools[]`
   declares the **local** name (`notes_search`).

3. **The filter.** Put a test AWS key into the request — the call must be rejected. Remember: the
   veto works only for a plugin whose actual trust is ≥ `trusted` **and** when the LLM gateway is
   enabled (`llmGateway.enabled: true`; the gateway is enabled by default — ADR-147). For a
   `community` plugin, `deny` is downgraded to `allow` (the log shows
   `plugin_filter.deny_downgraded`).

4. **Status and journal.** `GET /api/v2/plugins` (or the "Plugins" section) shows the version, mode,
   trust, scan verdict, content-hash and activity; the operations journal is
   `GET /api/v2/plugins/audit` (in the UI — the "Plugin journal" block of the "Plugins" section),
   the journal file is `{dataDir}/audit/plugins.jsonl`.

### 2.7. Where to read the plugin action journal

The journal is append-only: it is written by the `PluginAuditRepository` port
(`{dataDir}/audit/plugins.jsonl` in the file storage, the `plugin_audit` table in PostgreSQL).
There are three ways to read it:

| Way | How | What it returns |
|---|---|---|
| UI | Settings → **"Plugins"** → the **"Plugin journal"** block | the latest entries (time, plugin, action, outcome, reason) plus a "Refresh" button |
| HTTP API | `GET /api/v2/plugins/audit?limit=50&plugin=<name>` | `{entries: [...]}` — the tail of the journal; `limit` (50 by default, 500 at most), `plugin` — a filter by the plugin name |
| File | `{dataDir}/audit/plugins.jsonl` (one line — one entry) | the raw journal in full |

The rights to read the journal are the same as for reading the plugin registry: the administrator in
the server mode, the instance owner in the local (standalone) mode. **Reading the journal does not
change the plugin state** and creates no entries: it is a view, not an action on a plugin.

The entries describe the extension lifecycle: `install`, `activate`, `deactivate`, `rollback`,
`uninstall`, `scan`, `filter`, `token`. An entry carries the time (`ts`), the actor (`actor`), the
action, the outcome (`outcome`: `ok`/`rejected`) and the **reason code** (`reason`) — it shows which
gate the plugin did not pass.

---

## 3. `synth.pack` manifest reference

`synth.pack` is JSON in the bundle root. Parsing: `packManifestSchema` + `validatePackManifest`
(`packages/shared/src/types/pack.ts`). The schema is **strict** where it matters: for
`provides.promptBlocks[]`/`provides.llmFilters[]` an unknown field is an error, not a silent pass.

| Field | Required | What it is | Rules |
|---|---|---|---|
| `name` | yes | the plugin name | slug (`my-plugin`) or a scoped npm name (`@acme/synth-plugin-x`); lowercase Latin letters/digits, the separator is `-`; ≤ 214 characters. The tool namespace is derived from it |
| `version` | yes | the plugin version | semver `MAJOR.MINOR.PATCH` (+ prerelease/build) |
| `kind` | yes | the extension class | for a plugin — strictly `"plugin"` |
| `description` | yes | a short description | a non-empty string; visible in the inspection/catalog |
| `host` | no | a range of Synth versions | a semver range, a conjunction separated by a space (`>=0.13.0 <0.14.0`); `\|\|` is not supported. A mismatch — `plugin.host_mismatch` |
| `contracts` | no | contract versions | the values are semver ranges. **Only `contracts.extensionApi` is checked** (the major of the host contract; it is `1` now, the host declares `1.0.0`). The `promptBlocks`/`llmFilters`/`tools` keys are a declaration for the reader and for future checks. A major mismatch — `plugin.contract_mismatch` |
| `mode` | no | the execution mode | `inline` \| `remote` \| `both`; `inline` by default. The field is allowed only for `kind: "plugin"` |
| `provides` | yes | the declared contributions | see below; an empty `provides` is an invalid manifest |
| `permissions` | no | the declared accesses | `{ network: string[], secrets: string[], tools: string[], hooks: string[] }`. This is a **declaration**, not a permission: the actual access is decided by the permission layer and the egress policy |
| `trust` | no | the declared level/source | `{ level?: 'builtin'\|'verified'\|'trusted'\|'community', source?: string }`. An upper bound, never an increase: the actual level is resolved by the source. A plugin with a `level` above `trusted` (`builtin`/`verified`) is a **manifest error**; `trusted` and `community` are allowed |

### 3.1. `provides` — what exactly is validated

```json
"provides": {
  "tools": ["notes_search"],
  "promptBlocks": [{ "key": "plugin.my-plugin.notes", "tier": "context", "order": 120, "title": "Project notes" }],
  "llmFilters": [{ "id": "plugin:my-plugin:dlp", "phase": "pre_request", "failMode": "closed", "timeoutMs": 200 }],
  "memory": { "title": "Project memory", "description": "Facts and search", "capabilities": ["search", "write"] },
  "settings": {
    "type": "object",
    "properties": {
      "limit": { "type": "integer", "title": "Limit", "minimum": 1, "maximum": 50, "default": 10 },
      "mode": { "type": "string", "enum": ["fast", "deep"], "default": "fast" }
    }
  },
  "pipelines": [
    { "id": "plugin:my-plugin:nightly", "definition": { "name": "Nightly run", "mode": "act", "nodes": [ /* … */ ], "exits": [{ "kind": "none" }] } }
  ]
}
```

| Key | Shape | Rules |
|---|---|---|
| `tools[]` | an array of strings | non-empty, without duplicates; **local** names (without the `plugin_` prefix) |
| `promptBlocks[]` | `{ key, tier, order, title?, provenance? }` | `tier` — only `context`/`volatile`; `stable` is invalid; `key` is unique within the array; `order` is an integer; extra fields are forbidden |
| `llmFilters[]` | `{ id, phase, failMode?, timeoutMs? }` | `phase` — `pre_request`/`post_response`/`embedding`; `timeoutMs` is a positive integer; extra fields are forbidden |
| `memory` | `{ title?, description?, capabilities? }` | ADR-160: the plugin is a **memory provider** (§3.2). The schema is strict — an extra field is a manifest error |
| `settings` | a simplified JSON Schema (object) | ADR-160: the plugin settings schema for the UI and for write validation (§3.3) |
| `pipelines[]` | `{ id, path?, definition? }` | an inline `definition` in the `PipelineSpec` format — an **instance template** (§3.4) |

The `mcp`/`skills`/`agents` keys are usually empty for a plugin: they belong to other extension
classes (content packs, add-ons). If a plugin declares `tools`/`promptBlocks`/`llmFilters`, the
**actual registrations must match the declaration by name** — otherwise activation is rejected with
`plugin.provides_mismatch` (§4.4).

> **An empty `provides` is invalid.** A plugin without a single contribution will not install:
> `validatePackManifest` requires at least one element.

### 3.2. `provides.memory` — a memory provider (ADR-160)

Once `provides.memory` is declared, the plugin becomes a **memory provider**: the core lists it in the
registry (`GET /api/v2/memory/providers`), and the project/session policy
(`project.memory.provider` → `plugins.memory.defaultProvider`) selects **one** provider per project
(specification — `docs/MEMORY.md` §1–§2, Russian).

```json
{ "provides": { "memory": { "title": "Synth memory", "description": "…", "capabilities": ["search", "write", "index"] } } }
```

| Rule | Details |
|---|---|
| `title?` / `description?` | metadata for the UI and the registry |
| `capabilities?` | an **optional** declaration of what the provider can do (UI only), not a permission; non-empty strings without duplicates |
| strict schema | `.strict()` — a typo in the manifest is a manifest error, not a silent pass |
| `inline` only | the provider needs `facade.memory`/`facade.embed`; `provides.memory` on a `remote` plugin fails activation |
| a memory tool is required | at least one registered tool with the `memory` capability, otherwise activation is rejected |
| trust `community` | activation requires an explicit approve (`plugin.approval_required`, TTL 24 h; §7.3) |
| explicitness | having a tool with the `memory` capability does **not** make a provider by itself — the declaration is required |

### 3.3. `provides.settings` — the plugin settings schema

A **simplified** JSON-Schema-compatible schema (no full JSON-Schema renderer is pulled into the UI —
the form is generated without it, `packages/shared/src/types/settings-schema.ts`):

| What | Supported |
|---|---|
| root | `{ type: 'object', title?, description?, properties? }` |
| field | `type` — `string` / `number` / `integer` / `boolean` / `object` |
| field metadata | `title`, `description`, `default` |
| constraints | `enum` (a non-empty array of values of the same type — only `string`/`number`/`integer`), `minimum`/`maximum` (only `number`/`integer`) |
| nesting | `properties` — only on `object`, recursively |
| required | there are no required fields: a missing optional field is allowed |
| strictness | unknown keys of an object (the root and a nested `object` field) under a declared schema → a value validation error; an unknown field of the **schema** → a manifest parse error |

**Where it is used.** The schema is returned by `GET /api/v2/plugins/:name/settings` (`schema`), the
`PUT /api/v2/plugins/:name/settings` body is validated against it (`400 VALIDATION_ERROR` with
details), and the form in the admin “Plugins” section is generated from it. Without a schema the
settings have an arbitrary shape (any object is accepted). The values are read by the plugin itself
via `facade.getSettings` (§4.7).

### 3.4. `provides.pipelines` — plugin pipelines (inline definitions)

A plugin declares **instance pipeline templates**: `{ id, definition }`, where `definition` is the
engine specification `PipelineSpec` (`docs/PIPELINES.md` §2.2, Russian; without the server fields
`version`/`status`/`projectId` — the sync fills them in).

| Rule | Details |
|---|---|
| id | `plugin:<plugin name>:<id>` (the naming rule — §2.3.1; if the contribution id and the `definition` id diverge, the contribution id wins with a `warn`) |
| shape | `mode`, `nodes`, `exits` (plus optional `io`/`vars`) — `packPipelineSpecDefinitionSchema` (`shared/src/types/pack.ts`); the ADR-100 legacy shape (`steps`) stays valid for content packs only and never becomes an engine template |
| activation | on instance start and on plugin lifecycle hooks the host calls `syncPluginPipelines`: it creates a `scope:'instance'` record (`installedBy: {pack, version}`) and a published version `1` (`publishedBy: 'system'`) |
| idempotency | an existing template is **not overwritten** (a UI edit of the template survives restarts) |
| deactivation | templates of an inactive plugin (and pipelines removed from the manifest) are deleted; legacy templates with the `builtin` provenance are not touched by the sync |
| errors | an invalid specification of one pipeline does not break the others and does not fail the start (a log record and `failed`) |

Details and examples — `docs/PIPELINES.md` §2.16 (Russian).

---

## 4. Extension points

The contract of all three points lives in `@itphx/synth-shared` (browser-safe: only types and pure
functions). The facade is `PluginFacade` from `@itphx/synth-core`; on activation the host calls
`apply(facade)`.

```typescript
export type PluginDisposer = () => void | Promise<void>;

export interface PluginFacade {
  registerDisposer(disposer: PluginDisposer): void;
  registerPromptBlock(provider: PromptBlockProvider, opts?: { title?: string }): PluginDisposer;
  registerLlmFilter(filter: LlmCallFilter, opts?: { failMode?: 'open' | 'closed'; timeoutMs?: number }): PluginDisposer;
  registerTool(def: PluginToolDefinition): PluginDisposer;
  memory?: {                                  // the memory service (§4.5); may be absent
    readonly facts: MemoryFactRepository;
    readonly indexes: MemoryIndexRepository;
  };
  embed(texts: readonly string[], opts?: { provider?: string; model?: string }): Promise<number[][]>;
  getSettings<T extends Record<string, unknown>>(): Readonly<T>;
  secrets?: {                                  // ADR-160: obfuscation/deobfuscation (§4.8)
    obfuscate(sessionId: string, text: string): Promise<string>;
    deobfuscate(sessionId: string, text: string): Promise<string>;
    containsSecrets(text: string): boolean;
  };
}
```

Every registration returns a **disposer** — the inverse operation. On deactivation the host calls
the disposers **in the reverse order of registration**; a failure of one does not interrupt the
others. A `disposer` is idempotent — a repeated call does nothing.

A refused registration (a taken key, the tier `stable`, a reserved capability) **does not fail
activation**: the host writes a warning and returns a no-op disposer. But if such a contribution
was declared in `provides`, the reconciliation turns it into an activation failure.

### 4.1. `promptBlocks` — a system prompt block

```typescript
export const PROMPT_BLOCK_PROVIDER_TIERS = ['context', 'volatile'] as const;

export interface PromptBlockProvider {
  readonly key: string;
  readonly tier: 'context' | 'volatile';
  readonly order: number;
  readonly title?: string;
  load(ctx: PromptBlockContext): Promise<PromptBlockContent | string | null> | PromptBlockContent | string | null;
}

export interface PromptBlockContext {
  readonly sessionId: string;
  readonly agentRole: string;
  readonly language: string;
  readonly projectId?: string;
  readonly mode: 'plan' | 'act' | 'yolo';
  readonly query?: string;   // the text of the last user message
  readonly turnId?: string;  // the turn identifier
  readonly timestamp?: string;
}
```

**Where the block lands.** `SystemPromptComposer` walks the providers while assembling the prompt
and puts their blocks into **the same** array as the built-in ones: one sort (tier → `order`), one
concatenation, one manifest. In the manifest (`GET /api/v2/sessions/:id/prompt`) an entry looks like
`{ key, tier, order, source: "system", provenance: "plugin:<name>", status }`.

**Rules and restrictions.**

| Rule | Details |
|---|---|
| the tier `stable` is forbidden | `stablePrefix` is the prompt-cache boundary (ADR-070); a registration with `stable` is rejected, there is no silent downgrade to `context` |
| the key is unique within the instance | the recommended form is `plugin.<pluginName>.<slot>`; a taken key → a refused registration |
| `order` | a number inside the tier; for plugins `order ≥ 100` is recommended, so as not to compete with the built-in blocks (they occupy 5–90) |
| `provenance` | the host substitutes `plugin:<name>` automatically; it can be overridden in the returned object |
| character budget | `plugins.promptBlockMaxChars` (4 000 by default). If it does not fit — the **host** truncates the block (head + tail with a `[TRUNCATED: …]` marker) and sets `status: "truncated"` |
| degradation | an exception from `load()` → a `warning` in the log, the block is empty, the **turn does not fail** |
| no turn question | `query` is not set for the `task` subagent and for a pipeline step; a `volatile` block should sensibly stay empty in that case (the host does not require it) |
| prompt override | if the session has `settings.systemPrompt`, plugin blocks are **not added** (the user prompt replaces everything) |
| the `task` subagent | a known limitation: the subagent prompt is assembled outside the Composer, so a plugin block does not get there |
| Tool names in the block text | ADR-160: write `{{tool:<local>}}` placeholders — the host substitutes the full name `plugin_<ns>_<local>` from `provides.tools[]`; if any placeholder stays unresolved, the block is **not added** to the prompt and a `warn` is logged (fail-closed) |
| Blocks of memory providers | ADR-160: the host collects blocks of memory-provider plugins **only for the provider selected** by the project policy (`project.memory.provider` → `plugins.memory.defaultProvider`); with no provider selected, the blocks of all memory providers are excluded, other plugins are untouched |
| a pipeline step | it goes through the Composer, but with a narrowed context: `sessionId` = `pipeline:<runId>:<nodeId>`, `query`/`turnId`/`timestamp` are not filled in |

**Example: a block with retrieval against the turn's question.**

```typescript
import type { PromptBlockProvider } from '@itphx/synth-shared';

const provider: PromptBlockProvider = {
  key: 'plugin.my-plugin.facts',
  tier: 'volatile',           // changes every turn
  order: 110,
  title: 'Facts for the question',
  async load(ctx) {
    if (!ctx.query) return { content: '', status: 'empty' };
    const facts = await searchFacts(ctx.query, { projectId: ctx.projectId });
    if (facts.length === 0) return null;           // an empty block
    const text = facts.map((f) => `- ${f.text}`).join('\n');
    return { content: text, status: 'loaded' };     // longer than the budget — the host truncates it
  },
};
```

`searchFacts` is your code: the network only through the allowed hosts (`permissions.network` + the
instance egress policy, ADR-099), secrets — not from files, but through the instance API.

### 4.2. `llmFilters` — an LLM call filter

```typescript
export const LLM_FILTER_PHASES = ['pre_request', 'post_response', 'embedding'] as const;

export interface LlmCallFilter {
  readonly id: string;
  readonly phase: 'pre_request' | 'post_response' | 'embedding';
  readonly failMode?: 'open' | 'closed';
  readonly timeoutMs?: number;
  inspect(input: LlmFilterInput): Promise<LlmFilterVerdict> | LlmFilterVerdict;
}

export interface LlmFilterVerdict {
  readonly verdict: 'allow' | 'deny' | 'redact';
  readonly reason?: string;
  readonly code?: string;
  readonly redactedContent?: string;   // only `redact` in post_response (not supported in v1)
  readonly redactedTexts?: readonly string[]; // only `redact` in embedding
}
```

**What the filter sees.**

| Phase | Data | Effect on the call |
|---|---|---|
| `pre_request` | `messages` (**the whole session history**), `systemPrompt`, `tools`, `provider`, `model`, `sessionId` | a `deny` from a trusted filter — the call does not reach the provider; `redact` is **not supported** (the host records `plugin_filter.redact_unsupported` and continues) |
| `post_response` | the full response text (`content`), `usage` | observation only: `deny`/`redact` are rejected by the host (`plugin_filter.buffering_required`) — buffering the response is forbidden (ADR-036) |
| `embedding` | `texts` (an array) | `deny` — the embedding does not go out; `redact` — the texts are replaced with `redactedTexts` (the array lengths must match, otherwise fail-closed `deny`) |

**The text is already obfuscated.** `pre_request` is called **after** the obfuscation map: the filter
sees the request in the form in which it will go to the provider (the secrets are replaced with
placeholders).

**The gateway requirement.** The filters live inside `GatewayProvider`, therefore they apply **only
when `llmGateway.enabled: true`** (the gateway is enabled by default — ADR-147). With the gateway
disabled the call goes around the gateway contour and the filters are not called — that is not a
plugin error.

**The right to veto.** `deny`/`redact` act only for a plugin whose actual trust is ≥ `trusted`
(`builtin`/`verified`/`trusted`). For `community` the host downgrades the verdict to `allow` and
writes `plugin_filter.deny_downgraded` to the plugin journal. Anyone may observe (audit, metrics, a
signal).

**Failure and timeout.** `failMode` applies:

- `closed` — the call does **not** go to the provider (the reason is `plugin_filter.unavailable`,
  in the error text — `plugin_filter.timeout`/`plugin_filter.error`);
- `open` — the call goes through, the failure is recorded in the gateway audit.

The default: for a blocking phase (`pre_request`/`embedding`) with the right to veto — `closed`,
otherwise `open`. The filter's `timeoutMs` takes priority over the instance's
`plugins.llmFilterTimeoutMs` (1 000 ms by default). An unknown verdict (a typo in `verdict`) is
treated as a failure — that is, per `failMode`.

**Order.** The filters are traversed in registration order; the first `deny` from a trusted filter
stops the call (the remaining filters of that phase are not called).

**Example: a DLP filter with a veto.**

```typescript
import type { LlmCallFilter } from '@itphx/synth-shared';

const filter: LlmCallFilter = {
  id: 'plugin:my-plugin:secrets',   // the convention is: plugin:<name>:<filter>
  phase: 'pre_request',
  failMode: 'closed',
  timeoutMs: 150,
  inspect({ systemPrompt, messages }) {
    const text = [systemPrompt ?? '', ...(messages ?? []).map((m) => m.content)].join('\n');
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) {
      return { verdict: 'deny', code: 'private_key', reason: 'a private key was found in the request' };
    }
    return { verdict: 'allow' };
  },
};
```

**Example: masking embedding texts.**

```typescript
const embeddingFilter: LlmCallFilter = {
  id: 'plugin:my-plugin:embed-pii',
  phase: 'embedding',
  failMode: 'closed',
  inspect({ texts }) {
    const redacted = (texts ?? []).map((text) => text.replace(/\b\d{12}\b/g, '<ID>'));
    return { verdict: 'redact', redactedTexts: redacted };
  },
};
```

> **The streaming restriction.** In a stream the chunks go out as they are; `post_response` receives
> the already-sent response. Blocking/editing the response is deliberately not supported in v1.

### 4.3. `tools` — a tool for the model

```typescript
export interface PluginToolDefinition {
  name: string;                       // the local name, without `plugin_`
  description: string;                // the description for the model
  parameters: z.ZodTypeAny;           // a zod schema (the host validates the arguments)
  capabilities: ToolCapability[];     // mandatory
  execute: ToolExecutor;              // (params, ctx) => ToolResult
  jsonSchema?: Record<string, unknown>; // the schema for the model (otherwise converted from parameters)
}
```

**The namespace.** The name in the shared registry is composed by the **host**:
`plugin_<namespace>_<localName>`, where the namespace is the plugin name in lower case with
non-alphanumeric characters replaced by `_` (`my-plugin` → `my_plugin`). The manifest declares the
**local** name (`notes_search`) — so `provides.tools[]` does not depend on the namespace details. The
local name: `^[A-Za-z0-9][A-Za-z0-9_-]*$`, the `plugin_` prefix is forbidden (otherwise the
`provides` reconciliation would be ambiguous).

**The capabilities.** Mandatory and non-empty, the values are from `ToolCapability`: `file_read`,
`file_write`, `shell`, `search`, `web`, `git_read`, `git_write`, `task`, `user`,
`memory` (memory: provider tools — `search`/`write`/`forget`/`index`/`consolidate`/`graph`, full
names `plugin_synth_memory_*`) (`mcp` and `runtime`
are **reserved**: the first is the MCP layer, the second is core primitives that an admin cannot
disable). Without capabilities the tool would be invisible to the permission layer and to the
admin's disabling, therefore the registration is rejected.

**Availability.** It is decided by the permission layer (ADR-029), not by the tool: plugin tools are
addressed by the `plugin` group (matched **by source** `plugin`, not by capability) and obey the
session mode. In `plan` mode the mutating capabilities (`file_write`, `shell`, `git_write`) get
`deny` (ADR-025), in `act` — by the rules (`allow`/`ask`/`deny`); `search`/`file_read` are available
in `plan`. The instance can disable the tool by name (`plugin_<ns>_<tool>`) or by capability via
`PUT /api/v2/settings/tools-disabled` — but that will also disable the built-in tools with the same
capability.

**What arrives in `execute`.** `(params, ctx)`, where `ctx` is a `ToolContext`, but a **narrowed**
one: the host gives the plugin only the turn identifiers, the working directory and the narrow
`ctx.runtime` (commands and files through the session port).

| `ToolContext` field | What it is | When it arrives |
|---|---|---|
| `sessionId` | session id (in a pipeline — `pipeline:<runId>`) | always |
| `messageId` | message/call id | always |
| `workingDir` | working directory (project workspace) | always |
| `agentRole` | agent role | if set |
| `projectId` | session project id | if set |
| `abortSignal` | turn cancellation signal | if set |
| `runtime` | the narrow session runtime (`exec`/`fs`) — see below | `inline`: if the session port is available **and** the tool has a "file" capability; `out-of-process` (v2): instead of an object — the runtime proxy in the env plus `invocationId` in the context (§5.2.1) |
| `extra` | internal core state | **not passed** |
| `dataDir` | instance data root | **not passed** |

`ctx.extra` is the internal core object (`sessionManager`, `projectStore`, `eventBus`, stores, the
execution port, the security config); `ctx.dataDir` is the instance data root. Neither is handed
to the plugin: in **both** modes (`inline` and `out-of-process`) a plugin tool sees exactly this
minimum. Over the wire (`out-of-process`) the context is additionally serialized — only
`sessionId`/`messageId`/`workingDir` travel in the DTO (plus `invocationId` in protocol v2,
§5.3).

The core does the narrowing in **one place** — at the tool call — so the rule applies equally to
sessions, sub-agents (`task`) and pipeline steps. Built-in (`builtin`) and MCP tools receive the
context unchanged — the rule covers plugin tools only (`source: 'plugin'`).

**`ctx.runtime` — commands and files through the session port (ADR-138, Ф1).** The runtime is the
only supported way for a capability-dependent plugin tool to reach the
environment. This is **not** a relaxation of the narrowing: `ctx.extra`/`ctx.dataDir` are still
not passed, and `ctx.runtime` is a narrow object with exactly two explicitly listed methods.

```typescript
interface PluginRuntime {
  /** argv without shell: [file, ...args]. */
  exec(argv: string[], opts?: { cwd?: string; timeoutMs?: number }): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
  }>;
  fs: {
    readFile(path: string, maxBytes?: number): Promise<Buffer>;
    writeFile(path: string, data: Buffer | string): Promise<void>;
    stat(path: string): Promise<{ kind: 'file' | 'directory' | 'other'; size: number; mtimeMs: number }>;
    readdir(path: string): Promise<Array<{ name: string; kind: 'file' | 'directory' | 'other'; size: number }>>;
    realpath(path: string): Promise<string>;
  };
}
```

| What | How |
|---|---|
| `exec` | argv **without shell** (`[file, ...args]`): the argument values do not pass through the shell, so injection is impossible. The working directory and the timeout are optional options. |
| `fs` | file operations **in the same contour** as the commands: with `execution.mode=remote` that is the session executor, not the control plane. Paths are **absolute** (the caller resolves relative ones from `ctx.workingDir`). |
| `fs.writeFile` | an existing file is overwritten (the normal mode); the content is a `Buffer` or a string (UTF-8). |
| errors | a port failure arrives in the tool as is (`ExecutionError` — with the code and the text; `FsPathError` — with the machine code `not_found`/`permission`/…). The plugin can tell the reasons apart by the code. |
| FS unavailable | if the executor does not support filesystem operations — `ExecutionFsUnavailableError` (fail-closed, there is no silent fallback to the control plane). |

**Which capabilities need the runtime.** `file_read`, `file_write`, `shell`, `search`,
`git_read`, `git_write` — they work in the contour of the session executor, and `ctx.runtime`
is the only way to reach the commands and the files from there. `web`, `memory`, `user` are
the control plane contour — they do not need the runtime.

**The capability gate (ADR-138, slice 138c).** The runtime is handed out **only** to a tool
that has at least one "file" capability (`file_read`/`file_write`/`shell`/`search`/`git_read`/
`git_write`). A tool with the `memory`/`web`/`user` capability (or with no capability at all)
does **not** get `ctx.runtime` — the executor contour is not needed by it, and extra access to
files and commands is extra surface. The rule is the same for both transports:

- `inline`: the `ctx.runtime` field is simply absent;
- `out-of-process` (v2): the call has no `invocationId` — the binding is not registered, so
  any `/runtime/*` request is refused with `404` (`unknown_invocation`, §5.2.1).

The gate is decided by the **host** from the tool's capability in the registry
(`ToolDefinition.capabilities`) — a plugin cannot bypass it by renaming the tool or by the
wording in the manifest.

```typescript
const tool: Parameters<PluginFacade['registerTool']>[0] = {
  name: 'report_stats',
  description: 'Collects the repository statistics.',
  parameters: z.object({ repo: z.string() }),
  capabilities: ['file_read', 'shell'],
  async execute(params, ctx) {
    const { repo } = params as { repo: string };
    const cwd = `${ctx.workingDir}/${repo}`;
    // The command runs in the session executor contour, not in the control plane.
    const { stdout } = await ctx.runtime!.exec(['git', 'log', '--oneline'], { cwd });
    return { content: stdout };
  },
};
```

> **Direct `node:fs`/`child_process` in an inline plugin is an unsupported path.** It bypasses
> the session port (and therefore the permissions and the audit) and, in the split topology, it
> reads the control plane FS instead of the executor FS. The extension scanner and the review
> mark such code explicitly; move it to `ctx.runtime`.

**Example: the same tool in `out-of-process` (protocol v2).** A live `ctx.runtime` object does
not cross the wire — the plugin calls the host-side proxy (§5.2.1) with the `invocation_id` it
receives in the call context:

```typescript
// src/server.ts  →  dist/server.js
const RUNTIME_URL = process.env.SYNTH_RUNTIME_URL ?? '';
const RUNTIME_TOKEN = process.env.SYNTH_RUNTIME_TOKEN ?? '';

/** A command in the session executor contour (through the host). */
async function exec(invocationId: string, argv: string[], cwd?: string): Promise<string> {
  const response = await fetch(`${RUNTIME_URL}/runtime/exec`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${RUNTIME_TOKEN}`,
    },
    body: JSON.stringify({ invocation_id: invocationId, argv, ...(cwd ? { cwd } : {}) }),
  });
  const payload = (await response.json()) as
    | { stdout: string }
    | { error: { code: string; message: string } };
  if ('error' in payload) throw new Error(`${payload.error.code}: ${payload.error.message}`);
  return payload.stdout;
}

// POST /invoke, the `tools` point:
//   input = { parameters, context: { sessionId, messageId, workingDir, invocationId } }
// → ctx.invocationId is required to reach the runtime.
```

The right to perform the operation is still decided by the **host** (by the tool's capability)
— the proxy only carries an already permitted action into the executor contour.

**Boundaries.** The runtime is a **narrow** access point to the environment, and the two
contours implement it differently:

- **inline**: the runtime is an object in the core process (`ctx.runtime`); it works with the
  same port as the built-in tools;
- **out-of-process, protocol v2**: the runtime on the wire is a host-side proxy
  (`POST /runtime/exec`, `POST /runtime/fs/*`, §5.2.1): the plugin calls the host's proxy, and
  the host runs the command **in the session port** and returns DTOs. The plugin does not talk
  to the executor directly;
- **out-of-process, protocol v1**: the runtime on the wire is unavailable (the previous
  behaviour, §5.3).

**Runtime contour limitations.** v2 only; loopback only; the runtime token is a secret of its
own, separate from the plugin token; the invocation binding is mandatory (`404` without it);
`if_exists: 'fail'` is not supported (always overwrite); the runtime is available only for a
plugin process **started by the host**.

**Engine limitation.** The runtime appears where the context carries the session
port (`ctx.extra.executionPort`) — that is, in sessions and in sub-agents (`task`). Pipeline
steps build the context **without** `extra` (they have no session), so `ctx.runtime` does not
arrive there — a limitation of the pipeline engine, not of the plugin narrowing.

**The capability gate.** The runtime is a transport, not a permission: the host decides the
right to perform an operation by the tool's capability (`file_read`/`file_write`/`shell`/
`search`/`git_read`/`git_write` run in the executor contour; `web`/`memory`/`user` are the
control plane contour and need no runtime). A plugin tool without the required capability still
gets a refusal from the permission layer — the runtime does not bypass it. And the other way
round: a capability without a "file" one does not grant the runtime — the gate is two-sided
(see "The capability gate" above).

**Why you should set `jsonSchema`.** `parameters` is your zod schema; the host validates the
arguments with it (`safeParse`). But for the model the schema is converted by the host into JSON
Schema, and the converter recognizes the classes of **its own** copy of zod. The built bundle
carries its own copy — therefore an explicit `jsonSchema` (what the model sees) is safer and more
predictable.

**Example: a tool that returns an error without an exception.**

```typescript
import { z } from 'zod';
import type { PluginFacade } from '@itphx/synth-core';

const tool: Parameters<PluginFacade['registerTool']>[0] = {
  name: 'notes_search',
  description: 'Searches for a note by keyword.',
  parameters: z.object({ query: z.string().min(1) }),
  jsonSchema: {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query'],
  },
  capabilities: ['search'],
  async execute(params) {
    const { query } = params as { query: string };
    if (query.length < 2) {
      // An ordinary tool error: the content goes to the model as is, the turn does not fail.
      return { content: 'The query is too short: the minimum is 2 characters.', isError: true };
    }
    return { content: `Found for "${query}": 0 notes.` };
  },
};
```

### 4.4. Reconciling "declared ↔ registered"

After `apply()` and **before** the activation is committed, the host compares `provides` with the
actual registrations across all three points:

- `promptBlocks` — by `key`;
- `llmFilters` — by `id`;
- `tools` — by the local name.

A mismatch in either direction (`missing` — declared but not registered; `unexpected` — registered
but not declared) → an **activation refusal** `plugin.provides_mismatch` with a rollback of the
registrations already made. This is not nitpicking: it is how an inconsistent build is caught (for
example, the manifest has a new version of a block, while the bundle has the old one).

Typical causes:

| Symptom | Cause |
|---|---|
| `missing: plugin.my-plugin.notes` | the name/key in the manifest and in the code diverged (a typo, a different case) |
| `unexpected: notes_search` | the tool was forgotten in `provides.tools` (or an old name was declared) |
| `missing: plugin:my-plugin:dlp` | the filter was not registered because of a refusal (an unknown phase), while `provides` still lists it |

A rejected registration does not count as "registered": for example, a block with the tier `stable`
is rejected, and if it was declared in `provides`, the activation fails with `provides_mismatch`.

### 4.5. The memory service (`facade.memory`)

The core owns the instance memory data (facts and indexes with chunks — storage layer ports,
ADR-096), the plugin owns the memory logic (PROP-047). The facade gives the plugin **ready access
to that data** — with the same methods as the ports:

```typescript
facade.memory?.facts;    // MemoryFactRepository: save/get/list/delete/supersede/count
facade.memory?.indexes;  // MemoryIndexRepository: saveIndex/getIndex/listIndexes/deleteIndex/
                         // setState/replaceChunks/listChunks/deleteChunks/countChunks
```

**The namespace rule.** A memory record always belongs to a namespace. The host imposes
`plugin:<plugin name>` (the full plugin name, not the `plugin_<ns>_…` abbreviation used for tool
names) and **overwrites** the `namespace` with it: the value passed in is ignored, so a record
cannot be written into a foreign namespace.

**Isolation.** A plugin sees only its own memory:

| Operation | Behaviour |
|---|---|
| `save`/`saveIndex` | `namespace` is overwritten with the plugin's namespace |
| `get`/`getIndex` | a record of a foreign namespace → `null` (not "exists, but foreign") |
| `list`/`count`/`listIndexes` | the namespace is imposed: the `namespace` filter from the query is **ignored** |
| `delete`/`supersede`/`setState`/`deleteIndex` | own records only; otherwise "not found" (`false`). `supersede` checks **both** ids (the superseded fact and the new version) — otherwise a plugin could point `supersededBy` at a foreign fact; the new version must be **saved first** |
| `replaceChunks`/`listChunks`/`deleteChunks`/`countChunks` | own indexes only; a foreign index → `0`/empty list |

A namespace violation is **not** signalled by an exception — only "not found" goes outwards.
Otherwise the result would distinguish "foreign id" from "non-existent id", and an id sweep could
discover the contents of a foreign memory.

**The service may be absent.** `facade.memory === undefined` when the instance has no memory
service configured. That is **not an activation error**: a plugin must check for the service
(feature detection) and work correctly without it.

**Secrets and the event (ADR-160 F7).** Through the scoped wrapper (`engine/plugins/scoped-memory.ts`):

- when a **fact** is written, the host secret policy applies (`MemorySecretPolicy`: `reject` — the
  default, `mask`, `off`): a text with a secret pattern is not written, and the error carries the
  machine code `MEMORY_SECRET_REJECTED` (no secret value in the message);
- every successful fact or index mutation publishes `memory.updated` to the instance channel
  (`{ scope: 'facts'|'indexes', action, id?, provider? }` — no fact texts and no index corpus);
- for safe text storage and secret substitution in external I/O there is `facade.secrets` (§4.8).

**`inline` only.** Over the wire (`out-of-process`, §5) the memory service is not exported: a
remote plugin receives only serializable DTOs (§5.3).

**Example: a fact the plugin remembers.**

```typescript
export default {
  async apply(facade) {
    const memory = facade.memory;          // may be undefined — check it
    if (!memory) return;

    await memory.facts.save({
      id: 'deploy-policy',
      namespace: 'ignored',                 // the host overwrites it with its own
      version: 1,
      text: 'deployments go through Fleet',
      kind: 'decision',
      provenance: { sourceKind: 'session', sourceId: 's-42', capturedAt: new Date().toISOString() },
      confidence: 0.9,
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // Its own fact reads back; foreign ones are invisible.
    const facts = await memory.facts.list({ namespace: 'plugin:someone-else' });
    // → only this plugin's facts
  },
};
```

### 4.6. Embeddings (`facade.embed`)

A plugin needs a vector for a text — and it must not reach for the provider itself: in Synth
every LLM call goes through the gateway (ADR-036). The facade gives a **ready call** that
the host wraps in `GatewayProvider` (guards, obfuscation, rate limit, audit and the
`embedding` phase of the `llmFilters`):

```typescript
const vectors: number[][] = await facade.embed(['first text', 'second text']);
// vectors[i] — the vector for texts[i]
```

**Provider and model.** By default — the instance config: `plugins.embeddingProvider` and
`plugins.embeddingModel` (see [CONFIGURATION.md](./CONFIGURATION.md) §"Plugins
(`plugins.*`)"). A plugin may override them **in the call** — per field:

```typescript
await facade.embed(['text'], { provider: 'ollama', model: 'nomic-embed-text' });
```

An empty model means the default model of the provider. If there is no provider neither in the
config nor in the call, `facade.embed` **throws** `plugin.embedding_not_configured`: the host
does not fail, the plugin decides (whether to degrade or not to call it at all).

**Limits** (exceeding them → `plugin.embed_limit`, checked **before** the provider is
called):

| Limit | Value |
|---|---|
| texts per call | at most 64 |
| characters in one text | at most 8 000 |
| characters in total per call | at most 64 000 |

**The result.** There must be as many vectors as texts, and all of them must be **of the same
length**; otherwise — `plugin.embed_invalid_result`. Provider errors are propagated **as is**
(the plugin sees the reason; there are no secrets in the texts — the gateway ensures that).

**`inline` only.** Over the wire (`out-of-process`, §5) the service is not exported: protocol
v1 covers only the three extension points (§5.3).

### 4.7. Its own settings (`facade.getSettings`)

The settings of a plugin live in `plugins.json` next to the lock file
(`plugins[<plugin name>].settings`). The facade returns **its own** record:

```typescript
const settings = facade.getSettings<{ namespace?: string; limit?: number }>();
// → { namespace: 'notes', limit: 10 } or {} — if there is no record
```

The rules:

- **Its own only.** The plugin name is taken by the **host** (from the activation), not by
  the plugin: the settings of another plugin are invisible.
- **The default is `{}`**, never `undefined`: `getSettings().foo` does not fail.
- **The snapshot is read on every call** (the file is small), so changes apply **without a
  restart**. The effect on the already registered contributions (prompt blocks, filters,
  tools) is up to the plugin.
- **The schema is `provides.settings`** (§3.3): the API returns it, the write is validated against it
  and the UI form is generated from it. Without a schema the settings have an arbitrary shape (any
  object is accepted).

**Writing and the API (ADR-160 F5, S6).** The writer now exists: `writePluginSettings`
(`engine/plugins/settings.ts`) — an atomic read-modify-write (tmp → rename, ADR-005) that keeps the
records of the other plugins and the `enabled` flag of its own; the file is read on every
`getSettings`, so the plugin sees the new value without a restart. HTTP surface (**ADMIN** in
managed; `docs/API_V2.md` §5.36):

| Method | Path | Response |
|---|---|---|
| GET | `/api/v2/plugins/:name/settings` | `{ plugin, settings, schema? }` — `schema` comes from `provides.settings` of the installed plugin |
| PUT | `/api/v2/plugins/:name/settings` | the body is strictly `{ settings: { … } }` → `{ plugin, settings }`; schema validation: `400 VALIDATION_ERROR` with `details: string[]` |

After a successful write: a plugin audit record (action `settings` — the setting values are never
journaled) and the `plugins.updated { action: 'settings' }` event on the instance channel
(invariant 27) — clients and the UI re-read the value without a reload.

**`inline` only.** Over the wire (`out-of-process`, §5) the service is not exported: protocol
v1 covers only the three extension points (§5.3).

### 4.8. Session secrets (`facade.secrets`, ADR-160 F7)

A plugin tool does not receive `ctx.extra` with core internals (`narrowToolContext`), so it could
neither mask a session secret before storing it nor substitute a value for external I/O. The service
gives the plugin the only seam to the session obfuscation map (ADR-036) and the vault resolver
(ADR-151):

```typescript
const mask = await facade.secrets?.obfuscate(sessionId, text);   // known secrets → placeholders
const real = await facade.secrets?.deobfuscate(sessionId, text); // inverse substitution (fail-closed)
const bad = facade.secrets?.containsSecrets(text);              // does the text contain secret patterns
```

| Rule | Details |
|---|---|
| `obfuscate(sessionId, text)` | masks the session map values, the allowed `obfuscationRefs` and the vault values available to the session; new values are appended to the session map/refs by a pinpoint metadata mutation |
| `deobfuscate(sessionId, text)` | restores values from placeholders; an unresolved v2 token is **fail-closed** `SECRET_UNRESOLVED` (never swallowed) |
| `containsSecrets(text)` | pattern detection without revealing the values |
| the obfuscation session | the map/refs of this session; if both are empty and `parentId` exists — the parent's map (a subagent); no session — an error |
| audit | on an actual substitution/detection — a `scope:'vault'`, `action:'use'`, `actor:'plugin:<name>'`, `after:{consumer, op, count}` record — **without values and text** (invariant 13; best-effort) |
| service absent | `facade.secrets === undefined` — feature detection: the plugin must degrade (the core still runs the secret detector on the port, §4.5) |
| `inline` only | the service is not exported over the wire |

---

## 5. Two execution modes

One extension point contract — two transports. The mode is set by the manifest's `mode`.

| Aspect | `inline` | `out-of-process` (`remote`) |
|---|---|---|
| Where the code runs | in the core process | a separate Node process, HTTP/1.1 + JSON |
| Isolation | none | process-level: a crash/a memory leak does not bring down the core |
| Latency | ~0 | a round-trip per point call |
| Access to internals | the tool context is narrowed (§4.3), but the process is the same — the process Node API is reachable | only serializable DTOs |
| Files and commands | `ctx.runtime` — through the session port (§4.3) | over wire **v2** — `POST /runtime/*` through the host-side proxy (§5.2.1); unavailable for v1 |
| What the bundle needs | `dist/index.js` | `dist/server.js` |
| When to choose | `llmFilters` (the hot path), fast blocks, simple tools | heavy filters (ML, antivirus, DLP), blocks with a heavy load, untrusted code |

`mode: "both"` is a compromise: the host chooses `inline` if the bundle has `dist/index.js`,
otherwise `remote`. For `both` the bundle should have both entry points if you want predictability.

### 5.1. `inline`: the module contract

The host does an `import()` of the entry point and accepts **one of three forms**:

```typescript
export function apply(facade) { /* … */ }        // 1
export default { apply(facade) { /* … */ } };    // 2
export default function apply(facade) { /* … */ }// 3
```

Any other form → `plugin.module_invalid` ("the module was loaded, but the contract was not
fulfilled"). Loader restrictions: the file must lie inside the installation directory (containment by
`realpath` — `..`, absolute paths and symlinks pointing outside are rejected), the extension is
only `.js`/`.mjs`, the entry file size is ≤ 8 MiB. The `import()` is done with cache-busting
(`?v=<contentHash|mtime>`), so a reinstall does not serve the old module.

### 5.2. `out-of-process`: the wire protocol

```text
GET  /health        → 200 (no token; the process is alive)
GET  /capabilities  → { protocol: 2, name, version, points: { promptBlocks?, llmFilters?, tools? } }
POST /invoke        → { protocol: 2, point, id, input } → { output }
```

**Protocol versions.** `protocol: 1` is the base one (three extension points, no runtime on
the wire); `protocol: 2` adds the **runtime contour** (`POST /runtime/*` through the host,
ADR-138 Ф2). The host accepts both: a v1 plugin works as before (the `/invoke` body carries
`protocol: 1`, no runtime on the wire), a v2 plugin gets `protocol: 2` and the runtime contour.
The version in the `/invoke` body is an **echo** of the version the plugin declared in
`/capabilities`.

- **Loopback only**: `127.0.0.1`/`::1`/`localhost`, the scheme is `http://`.
- A **bearer token** on `/capabilities` and `/invoke` (not on `/health`). The token is the
  instance's, from the file `{dataDir}/secrets/plugin-token` (`0600`); the host passes it to the
  process in the environment.
- The **process environment** is exactly: `PATH`, `NODE_ENV`, `SYNTH_PLUGIN_PORT=0`,
  `SYNTH_PLUGIN_TOKEN`, `SYNTH_RUNTIME_URL`, `SYNTH_RUNTIME_TOKEN` (the runtime contour,
  §5.2.1). No other Synth process variables are passed to the plugin.
- **Readiness**: the server prints to **stdout** the line `SYNTH_PLUGIN_READY port=<n>`; the host
  reads it and then polls `/health`. Stdout only: diagnostics go to stderr.
- **Errors**: `{ error: { reason, message } }` with `reason` from `invalid_request`/`unknown_point`/
  `unknown_id`/`unauthorized`/`timeout`/`internal_error`/`protocol_mismatch`.
- **Identity**: `name`/`version` in `/capabilities` must match the manifest, otherwise
  `protocol_mismatch` (fail-closed).
- **Tools** are declared in `points.tools[]` (`name` — local, `description`, `parameters?` — a JSON
  Schema, `capabilities` — **mandatory**), and not through `apply()`: there is no code in the host
  process.

#### 5.2.1. The runtime contour (protocol v2, ADR-138 Ф2)

For a plugin that declared `protocol: 2` the host starts **its own** loopback runtime proxy
and passes its address and token in the process environment:

| Variable | What it is |
|---|---|
| `SYNTH_RUNTIME_URL` | the address of the host-side proxy (`http://127.0.0.1:<port>`) |
| `SYNTH_RUNTIME_TOKEN` | the proxy's bearer token — a secret **separate** from `SYNTH_PLUGIN_TOKEN` |

Runtime requests (JSON body, JSON response):

```text
POST /runtime/exec        → { invocation_id, argv, cwd?, timeout_ms? } → { stdout, stderr, exit_code }
POST /runtime/fs/read     → { invocation_id, path, max_bytes? }        → { data_base64 }
POST /runtime/fs/write    → { invocation_id, path, data_base64, if_exists? } → {}
POST /runtime/fs/stat     → { invocation_id, path }                    → { kind, size, mtime_ms }
POST /runtime/fs/readdir  → { invocation_id, path }                    → { entries: [{ name, kind, size }] }
POST /runtime/fs/realpath → { invocation_id, path }                    → { path }
```

- **Invocation binding.** The host registers the invocation for the duration of the `tools`
  call and removes the binding right after the call. The plugin receives the `invocation_id` in
  `context.invocationId` of the `/invoke` body; a request with an unregistered id → `404`
  (`unknown_invocation`). A plugin cannot run a command "in someone else's" call and cannot
  keep a binding after the call ends.
- **Token** — bearer, compared in constant time; the value is never written to the logs and
  never returned in responses (the token is cut out of the port error texts).
- **Errors** — `{ error: { code, message } }`: the FS port codes
  (`not_found`/`permission`/`too_large`/`exists`/`invalid`/`unresolvable`), the execution reasons
  (`nonzero_exit`/`timeout`/`spawn_failed`/`policy_denied`) and the proxy codes
  (`invalid_request`/`unknown_invocation`/`unauthorized`/`unsupported_option`/`internal_error`).
  The HTTP status follows the code (404/403/409/413/400/504/500).
- **Limitations.** `if_exists: 'fail'` is **not supported** (`400`, `unsupported_option`): the
  runtime always overwrites the file, as in the inline contour (diverging semantics between the
  two contours is forbidden). The request body is up to 32 MiB; `max_bytes` for reads is up to
  64 MiB (the default is 16 MiB, as in inline). `argv` is **without shell**, as in inline.
- The plugin does **not** talk to the executor directly: the host is the only point (and it
  applies the permission layer and the audit).
- **The runtime is available only for a process started by the host.** If the plugin process is
  started externally (`descriptor.remote`), the host has no proxy address to hand to the plugin —
  the runtime on the wire is not provided.

A minimal server (`dist/server.js` is a **script**, the host runs it: `node dist/server.js`):

```typescript
// src/server.ts  →  dist/server.js
import { createServer } from 'node:http';

const TOKEN = process.env.SYNTH_PLUGIN_TOKEN ?? '';
const PORT = Number(process.env.SYNTH_PLUGIN_PORT ?? '0');
const PLUGIN = { name: 'my-plugin', version: '0.1.0' };

const server = createServer((req, res) => {
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  if (req.method === 'GET' && req.url === '/health') {
    json(200, { status: 'ok' });
    return;
  }
  if (req.headers.authorization !== `Bearer ${TOKEN}`) {
    json(401, { error: { reason: 'unauthorized', message: 'bad token' } });
    return;
  }
  if (req.method === 'GET' && req.url === '/capabilities') {
    json(200, {
      // Protocol version: 2 — with the runtime contour (§5.2.1), 1 — without it.
      // The host accepts both.
      protocol: 2,
      ...PLUGIN,
      points: {
        promptBlocks: [
          { key: 'plugin.my-plugin.notes', tier: 'context', order: 120, title: 'Project notes' },
        ],
        tools: [
          {
            name: 'notes_search',
            description: 'Searches for a note by keyword.',
            parameters: {
              type: 'object',
              properties: { query: { type: 'string' } },
              required: ['query'],
            },
            capabilities: ['search'],
          },
        ],
      },
    });
    return;
  }
  // POST /invoke: parse the body, call the point, answer { output } — see the DTO format
  json(400, { error: { reason: 'unknown_point', message: 'not implemented in example' } });
});

server.listen(PORT, '127.0.0.1', () => {
  const address = server.address();
  const actual = typeof address === 'object' && address ? address.port : PORT;
  // The only line the host reads from stdout.
  console.log(`SYNTH_PLUGIN_READY port=${actual}`);
});

process.on('SIGTERM', () => process.exit(0));
```

The types `PluginServerOptions`/`PluginServerHandle`/`PluginServerFactory` in `@itphx/synth-shared`
describe the shape of the server for tests and helper wrappers; **the host itself does not import
the factory** — it runs the file as a script and waits for the readiness line.

Building the second entry point: `esbuild src/server.ts --bundle --format=esm --platform=node
--target=node20 --outfile=dist/server.js`.

> **A `package.json` with `"type": "module"` is mandatory** in the bundle root: without it Node
> treats a `.js` file as CommonJS, and `import`/`export` in the entry point do not work (this
> concerns both modes).

### 5.3. What crosses the boundary

Only serializable DTOs:

| Point | Input | Output |
|---|---|---|
| `promptBlocks` | `PromptBlockContext` | `{ content, provenance?, status? }` (a string/`null` is also allowed) |
| `llmFilters` | `LlmFilterInput` | `LlmFilterVerdict` |
| `tools` | `{ parameters, context: { sessionId, messageId, workingDir, invocationId? } }` | `{ content, isError? }` |

Storage ports, the core registries, `GatewayProvider`, `ToolContext.extra` and
`ToolContext.dataDir` are **not** exposed outwards (in `inline` mode either — the core narrows the
tool context for plugins, see §4.3). The memory service `facade.memory` is not exported over the
wire either — it is available to `inline` plugins only (§4.5).

The same holds for the other facade services: **`facade.embed` and `facade.getSettings` are not
available in `out-of-process`** — the wire protocol covers only the three extension points
(`promptBlocks`/`llmFilters`/`tools`), and neither embeddings nor settings are part of its DTOs.
A plugin that needs them runs in the `inline` mode (§4.6, §4.7).

**`ctx.runtime` does cross the boundary — but only in protocol v2 (ADR-138 Ф2).** A plugin that
declared `protocol: 2` gets the runtime on the wire: the host starts a loopback proxy (§5.2.1)
and, for the duration of the `tools` call, registers an invocation bound to the session
execution surface. Only the runtime DTOs cross the wire (`argv`/`path`/`base64`/error codes) —
the port itself, `ctx.extra` and `ctx.dataDir` never reach the plugin.

A **v1** plugin (protocol v1) works as before: the runtime on the wire is not provided. The
`SYNTH_RUNTIME_URL`/`SYNTH_RUNTIME_TOKEN` variables are still present in the process environment
(the protocol version becomes known only after `GET /capabilities`, while the environment is
fixed at launch), but the invocation binding is **not registered** for a v1 plugin — every
`/runtime/*` call is refused with `404` (`unknown_invocation`). In practice the runtime is
unavailable for v1.

| What | inline | out-of-process (v2) | out-of-process (v1) |
|---|---|---|---|
| commands and files | `ctx.runtime` (an object in the process) | `POST /runtime/*` through the host-side proxy | unavailable (`404`) |
| who executes | the session port | the session port (the host is the intermediary) | — |
| binding | the call context | `invocation_id` for the duration of the call | — |

---

## 6. Bundle rules (bundle-only)

A plugin is distributed as a **self-contained ESM bundle**: everything needed at runtime is inlined
into the bundle files. `npm install` is not run for a plugin, `node_modules` never appears, and
there is no runtime resolution of npm dependencies.

### 6.1. What may and may not go into the bundle

| Artifact | Rule |
|---|---|
| ordinary files and directories | yes |
| `node_modules/`, `.git/` | are not part of the bundle (skipped during installation) |
| symlinks | are not read: they are skipped during installation, and in archives they are **rejected** (fail-closed) |
| devices, FIFOs, hardlinks | are rejected in archives |
| the entry point | `.js`/`.mjs`, inside the bundle directory, ≤ 8 MiB |
| `@itphx/*` | may be left external, but the **safer** option is `import type` only (erased by the build): a runtime import of a host package requires a permission from the plugin directory |
| other npm dependencies | must be inlined into the bundle |
| binary assets | are copied byte for byte; only the text files enter the `content_hash` (the scanner sees the binary ones too) |

### 6.2. What the scanner does

The scanner is **static and advisory**: the code is not executed, the scanner only issues a verdict;
the install policy matrix blocks the installation (§7). The categories of findings (7):

| Category | What it looks for |
|---|---|
| `exfiltration` | reading `process.env`, access to `.env`/`id_rsa`/`credentials.json`/certificates, `~` |
| `injection` | "ignore previous instructions", requests to reveal the prompt, a role change, hiding from the user, inline shell |
| `destructive` | `rm -rf`, filesystem deletion, `DROP`, `chmod 777`, `sudo`, `child_process` |
| `persistence` | `crontab`, `systemd`, shell rc files, `authorized_keys`, global installations, install scripts |
| `network` | network calls, sockets, DNS, remote execution |
| `obfuscation` | encoded strings, `eval`, dynamic imports |
| `invisible_unicode` | zero-width, bidi, unicode tags, soft hyphen |

The `severity → verdict` boundaries: `info|low → safe`, `medium → caution`,
`high|critical → dangerous`. The verdict of the bundle is the maximum over the findings.

The structural quotas: **50** files, **1024 KiB** in total → no higher than `caution`; **256 KiB** per
file or an executable binary → `dangerous`. The exceptions are `.skillignore` files in the gitignore
style (`#`, `!`, `/`, `*`, `**`, "the last match wins").

The practical conclusion: do not write `child_process`, `eval`, a read of `process.env` next to the
network, or "hidden" unicode characters in the bundle — that is either `caution` (a manual
confirmation) or `dangerous` (a block).

**`package.json` is npm metadata, not code.** The text and composite rules (`PLUGIN_SCAN_RULES`)
are not applied to `package.json` (at the root or nested): npm always puts it into the tarball,
while Synth unpacks the tarball itself and never runs npm lifecycle scripts — the `scripts` section
(for example, `"clean": "rm -rf dist"`) produces no finding. Invisible unicode and the
prompt-injection dictionary are still checked like for any other text file.

---

## 7. Trust and install policy

Plugins inherit the extension trust model (PROP-068 §4). The levels (from the highest):
`builtin` → `verified` → `trusted` → `community`. The level is **resolved by the source**, not by
the manifest:

| Installation source | Where the trust comes from |
|---|---|
| CLI `synth plugin install --trust <level>` | the flag value (default `community`) |
| API `POST /api/v2/plugins/install { trustLevel }` | the request value |
| the deploy directory (`plugins.deployDir`) | `plugins.deployTrust` (default `trusted`) |
| the extension registry | the `trust_level` of the registry entry — the **source of truth** for publication |

`trust` in the manifest is only an **upper bound** (a claim); the actual level is determined by the
source. Trust cannot be raised by the manifest.

### 7.1. Trust floor

`plugins.trustFloor` (`trusted` by default) is the minimum level **for installing** a plugin. The
check runs **before** the install policy and before the scan decision:

```text
manifest → bundle contents/hash → fail-closed (scan+executionEnabled) → trust-floor → scan →
runtime-install → install-policy (allow/ask/block)
```

If the trust is below the threshold — a refusal `plugin.trust_below_floor` (nothing is written to
disk). That is why a local plugin is installed with `--trust trusted`: otherwise the default
`community` does not pass the threshold.

### 7.2. The install policy matrix for plugins

For `kind: "plugin"` a separate cell of the matrix applies — it **does not depend** on the trust:

| Scan verdict | Decision | What happens |
|---|---|---|
| `safe` | `allow` | installation into `installed/<name>@<version>/`, an entry in the lock |
| `caution` | `ask` | the bundle goes to `quarantine/<name>@<version>/`; the installation is **not finished** — an explicit `approve` is needed |
| `dangerous` | `block` | a refusal `plugin.scan_rejected` |

Confirming the quarantine (`synth plugin approve <name>` / `POST /api/v2/plugins/:name/approve`)
re-runs the gates and compares `PLUGIN_INTEGRITY.json` with the actual hash; after that the bundle
is moved into `installed/`. The rules of the confirmation — §7.3.

### 7.3. Installation approval: content hash and a 24-hour window

The verdict `caution` is not a block but a **request for an approval**. The approval is issued
automatically when the bundle is put into quarantine and lives for **24 hours** (ADR-090 §9
"Decisions"):

| What | Value |
|---|---|
| What it is bound to | the **content hash** of the bundle (sha256 over the set of text files) |
| Who issued it | the initiator of the quarantine placement (in managed — `ADMIN` or a service key with the `addons:install` scope, granted by an admin) |
| When | the moment of issuance (ISO-8601) |
| The window | **24 h** from the moment of issuance (`PLUGIN_APPROVAL_TTL_MS` in `engine/plugins/approval.ts`) |
| Where it is stored | `plugin-approvals.json` in the root of the plugin layer layout (`<home>/plugin/` or `{dataDir}/plugin/`) |

The approvals file sits **next to** `plugins.lock.json`, but **outside** the bundle directory: the
quarantine is a directory, and replacing it (re-installing/swapping the bundle) must not erase the
issued approval — otherwise the swapped content would pass under the old approval. The record
survives a process restart.

On `approve` the approval is checked **first** (before the other gates):

```text
approve → approval?
   • no approval → the other gates work as before (there is nothing to compare with)
   • expired (more than 24 h)         → 409 plugin.approval_expired
   • the content hash does not match  → 409 plugin.approval_stale
   • otherwise → the gates → the move into installed/ + the lock entry
```

- **An expired approval** (`plugin.approval_expired`): the administrator's decision has expired — the
  bundle has to be installed again (that issues a new approval) and approved again.
- **A bundle changed after the approval** (`plugin.approval_stale`): the content of the quarantine no
  longer matches the one the approval was issued for — such an approval does not apply (this is the
  "revocation" without a separate API: there is no need for a separate revocation handle, it is
  enough to stop trusting the hash).

**Who may approve.** The `approve` action itself (that is, the installation from the quarantine) is
available in managed to **`ADMIN` only** (`approveGuard: requirePermission('ADMIN')`); in core
(standalone) — a single `requireAuth`. The scope `addons:install` opens installation/activation, but
**not** the approval.

### 7.4. Managed plugins (deploy-time)

Plugins delivered **by an image or a PVC** (`plugins.deployDir`) are installed when the instance
starts and **cannot be removed** via the API/CLI:

- `plugins.deployTrust` (default `trusted`) — the trust of the deploy bundles;
- `plugins.managedReadonly` (default `true`) — a plugin is managed ⇔ `managedReadonly` is on and
  (`lock.source === "deploy"` or `lock.identifier` is inside `deployDir`);
- an attempt to `DELETE /api/v2/plugins/:name` or to update → `403 plugin.managed_readonly` (the
  CLI exits with code 1).

Why it is so: a plugin removed by hand would come back on the next start, and an `update` would
replace the image's delivery. Changing such a plugin means a **new image or a redeployment of the
directory**. For the author this means: if your plugin is planned for the managed contour, its
version must be raised together with the image.

---

## 8. Testing a plugin

### 8.1. The layer's contract suite

The core has a "passport" of the extension contract — `describePluginContract`
(`@itphx/synth-core`): a set of checks that the layer must satisfy. It runs on **8 fixtures** (the
reference one plus one violation each: `stable-block`, `bad-phase`, `bad-verdict`, `provides-mismatch`,
`unknown-capability`, `reserved-tool-name`, `untrusted-deny`) and on **two transports** — 23 checks
per transport.

What exactly is checked:

| Block | Checks |
|---|---|
| `promptBlocks` | the tier/keys/`order`; `stable` is rejected; the character budget; `status` (`empty`/`truncated`); the block lands in the prompt, `provenance` = `plugin:<name>` |
| `llmFilters` | valid phases; the traversal order = the registration order; the default `failMode` matches the trust; an unknown verdict is treated per `failMode`; the downgrade of an untrusted veto |
| `tools` | the namespace `plugin_<ns>_<tool>`; no collision with the builtin/MCP ones; the source `plugin`; the tool is visible to the permission layer and can be forbidden; `deregister` works |
| `provides` | the reconciliation of all three kinds of contributions by name |
| dispose | after `deactivate()` not a single registration is left |
| the ban on bypasses | an unknown/reserved capability, a foreign namespace, a declared trust above the actual one |

> **An honest clarification.** `describePluginContract` is the "passport" of the **layer**: the
> fixtures are built into the core, and an arbitrary bundle cannot be substituted there. To verify
> **your** plugin use the recipe from §8.2 — it checks the same properties on your bundle.
>
> The contract suite is available through a separate subpath (it is not part of the main package
> bundle — it needs `vitest`, which is absent from the production image):
>
> ```typescript
> import { describePluginContract, createContractHarness } from '@itphx/synth-core/engine/plugins/contract.js';
> ```
>
> `createContractHarness` assembles the reference harness (the registries, the composer, the gateway,
> the permission layer) — it can be reused in the integration test of your bundle instead of a manual
> assembly.

### 8.2. An integration test for your plugin

`PluginHost`, `PromptBlockRegistry`, `LlmFilterRegistry`, `ToolRegistry` and
`createInlinePluginLoader` are public exports of `@itphx/synth-core`. That is enough to run the
"passport" on **your** bundle:

```typescript
// test/contract.test.ts
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, beforeEach } from 'vitest';
import {
  PluginHost,
  PromptBlockRegistry,
  LlmFilterRegistry,
  ToolRegistry,
  createInlinePluginLoader,
} from '@itphx/synth-core';
import { pluginsConfigSchema } from '@itphx/synth-shared';

const ROOT = process.cwd();               // the plugin directory
const read = (rel: string) => readFile(join(ROOT, rel), 'utf8');

/** A minimal audit journal: the host needs a port, the content does not matter to the test. */
const audit = {
  entries: [] as unknown[],
  async append(entry: unknown) { this.entries.push(entry); },
  async list() { return this.entries; },
  async clear() { this.entries = []; return 0; },
} as never;

describe('the my-plugin contract', () => {
  let host: PluginHost;
  let tools: ToolRegistry;
  let promptBlocks: PromptBlockRegistry;
  let llmFilters: LlmFilterRegistry;

  beforeEach(() => {
    tools = new ToolRegistry();
    promptBlocks = new PromptBlockRegistry();
    llmFilters = new LlmFilterRegistry();
    host = new PluginHost({
      audit,
      // For the test the trust must not interfere: the `community` policy + execution enabled.
      config: { ...pluginsConfigSchema.parse({}), executionEnabled: true, trustFloor: 'community' },
      hostVersion: '0.12.0',
      loader: createInlinePluginLoader(),
      tools,
      promptBlocks,
      llmFilters,
      logger: { warn: () => undefined },
    });
  });

  it('activates, provides a block, a filter and a tool; deactivates with no leftovers', async () => {
    const manifest = JSON.parse(await read('synth.pack'));
    const result = await host.activate(
      {
        name: manifest.name,
        version: manifest.version,
        manifest,
        rootDir: ROOT,
        entry: 'dist/index.js',
        trustLevel: 'trusted',
        installKind: 'deploy',
        files: { 'synth.pack': await read('synth.pack'), 'dist/index.js': await read('dist/index.js') },
      },
      { actor: 'test' },
    );

    expect(result.outcome).toBe('activated');

    // promptBlocks: the key, the tier, the provenance
    const block = promptBlocks.get('plugin.my-plugin.notes');
    expect(block?.provider.tier).not.toBe('stable');
    expect(block?.provenance).toBe('plugin:my-plugin');

    // tools: the namespace and the source
    expect(tools.get('plugin_my_plugin_notes_search')?.source).toBe('plugin');

    // llmFilters: exactly one is registered
    expect(llmFilters.size).toBe(1);

    // dispose discipline: after deactivation the registries are empty
    await host.deactivate('my-plugin');
    expect(promptBlocks.size).toBe(0);
    expect(tools.listPlugin()).toHaveLength(0);
    expect(llmFilters.size).toBe(0);
  });
});
```

Check on your plugin the same things the passport checks:

- [ ] the block key starts with `plugin.<name>.`, the tier is not `stable`, `order` is set;
- [ ] the budget: a block longer than `plugins.promptBlockMaxChars` is truncated with
      `status: "truncated"` (check it with a long response);
- [ ] `provides` matches the actual registrations (the activation does not fail with
      `provides_mismatch`);
- [ ] the filter: the `phase` is valid; the `failMode` is deliberate; a `deny` for `community` does
      not block;
- [ ] the tool: the name is local, the capabilities are non-empty, the arguments are validated, the
      errors are returned as `isError`, not as an exception;
- [ ] after `deactivate()` there are no blocks, filters or tools left.

### 8.3. Verifying on a live instance

1. `synth plugin scan ./my-plugin` — the verdict and the findings (exit code 1 for `dangerous`);
2. `synth plugin install ./my-plugin --trust trusted` → restart the instance;
3. the "Plugins" section: activity, scan verdict, trust, mode;
4. `GET /api/v2/sessions/:id/prompt` — the block in the manifest;
5. the plugin action journal — the "Plugin journal" block of the "Plugins" section or
   `GET /api/v2/plugins/audit` (the `install`/`activate`/`filter` actions and the
   refusal codes); the journal file is `{dataDir}/audit/plugins.jsonl`.

---

## 9. Installation and updates

### 9.1. Sources

| Kind | CLI | Integrity check | What is written to the lock |
|---|---|---|---|
| a directory | `synth plugin install ./my-plugin` | none (the installer reads the files) | `source: local`, the absolute path |
| a local archive | `synth plugin install ./dist/my-plugin-0.1.0.tgz` | `ref = sha256:<hash of the archive>` is computed on the fly | `source: local`, the path, `ref` |
| npm | `synth plugin install my-plugin --version 0.1.0` (or `my-plugin@0.1.0`, `@scope/my-plugin@0.1.0`) | the SRI `sha512` (`dist.integrity`) is **mandatory**, `shasum` — additionally; no SRI → a refusal | `source: npm`, the exact version, `registry` |
| an https URL | `synth plugin install https://…/my-plugin-0.1.0.tgz --sha256 <64-hex>` | the `sha256` pin is **mandatory** | `source: url`, the URL, `ref` |

The kind of the source is derived from the `<ref>`; it can be set explicitly with
`--source dir|archive|npm|url`. For a URL the pin is mandatory: an arbitrary address without a hash
is not installed. The network goes through the shared egress layer (proxy, TLS/CA, ADR-099), the
redirects are checked (a transition to `http:` is rejected), the download limit is 32 MiB.

**The npm spec syntax (`name@version`).** In the “Settings → Plugins → Install” form and in the
CLI (`synth plugin install`), an npm source can be given as a whole string `name@version` (for
example, `my-plugin@0.1.0`), `@scope/name@version` (for example,
`@itphx/synth-plugin-memory@0.2.0`) or a tag (`name@latest`): the name and the version are parsed
automatically and go to the `npm` source (in the CLI the version from the spec is equivalent to
`--version`; a mismatch with an explicit `--version` is a usage error). Explicit paths (`./`,
`/`, `~`), archives `.tgz`/`.tar.gz` and `https://` addresses still resolve to
`dir`/`archive`/`url`.

**The npm source registry (ADR-161).** The `npm` source takes the metadata and the bundle from the
`plugins.registry` registry (the default is `https://registry.npmjs.org`; env
`SYNTH_PLUGINS_REGISTRY`, a runtime override in “Settings → Plugins”). The normalized registry address
(trim, no trailing slash, a lowercase host) is written into the `plugins.lock.json` record
(`registry`) and into the rollback step `previous`: `update`/`rollback` return to the same registry,
not to the instance's current default.

**Trust by registry.** `plugins.trustedRegistries` (the default is our Gitea npm registry
`https://git.itphx.ru/api/packages/itphx/npm`; env `SYNTH_PLUGINS_TRUSTED_REGISTRIES` — a JSON
array or csv, replaces the whole list) lists the registries whose plugins get the
`trusted` trust level **regardless of what was requested** (the effective trust is raised to
`trusted`, never lowered; `builtin`/`verified` keep their own). This is the regular path for a
company-internal registry: a plugin from a trusted registry is installed without an explicit
`--trust trusted` at `trustFloor: trusted`. A registry outside the list follows the ordinary trust
policy (the requested level, the default being `community`), so `--trust trusted` stays mandatory.

The archive is unpacked by its own code: ustar/pax/GNU long name are supported, only ordinary files
and directories are extracted; symlinks, hardlinks, devices, FIFOs, absolute paths, `..`, Windows
drives and exceeding the limits (500 entries / 16 MiB per file / 64 MiB in total) — a refusal.

### 9.2. CLI

```bash
synth plugin list [--json]
synth plugin install <ref> [--source …] [--version …] [--sha256 …] [--trust …] [--activate] [--yes]
synth plugin outdated [--json]                       # what can be updated (lock source, registry)
synth plugin update <name> [--version …] [--sha256 …] [--activate] [--yes]
synth plugin update --all [--yes]                    # update every plugin with an available update
synth plugin rollback <name>
synth plugin approve <name> [--version …] [--activate] [--yes]
synth plugin enable <name> | disable <name>
synth plugin remove <name> [--keep-files] [--yes]
synth plugin scan <path> [--json]
```

`install <name>` (an npm name `name`/`@scope/name`, a spec `name@version`/`@scope/name@version`)
is the installation **by name from the `plugins.registry` registry** (the version comes from the
spec, `--version` or `latest`/a dist-tag). `outdated` compares
what is installed with what is available in the source of the lock record (for npm — the `registry`
of the record); `--json` returns a machine-readable list (the name, the current and the available
version, the registry, an error of the registry access if any). `update --all` updates every plugin
with an available version; plugins without an update and `managedReadonly` ones are skipped, a
failure of one does not block the others.

The exit codes: `0` — the operation was performed (including "the bundle is in quarantine" and "it
was not installed" for `remove`), `1` — a refusal (the reason code goes to stderr). The common path
flags: `--data-dir`, `--config`, `--home`.

Remember: `install`/`update`/`remove` from the CLI are **offline operations**; they pass
`installKind: "deploy"`, so the `plugins.runtimeInstall` policy does not apply to them, and the
changes take effect after a restart. Managing a live instance — the API/UI: in standalone
`POST /api/v2/plugins/update` applies an update **on the fly** when `plugins.runtimeInstall: allow`
is set (in the CLI — always with a restart).

### 9.3. HTTP API

| Action | Request | Success |
|---|---|---|
| the list | `GET /api/v2/plugins` | `200 { plugins: [...] }` |
| the details (manifest + integrity) | `GET /api/v2/plugins/:name` | `200 { plugin, manifest?, integrity? }` |
| installation | `POST /api/v2/plugins/install` `{source?, path?, name?, version?, url?, sha256?, trustLevel?}` | `201` installed, `202` an `approve` is needed |
| confirmation | `POST /api/v2/plugins/:name/approve` | `200` (or `409` — expired/invalid approval) |
| enable/disable | `POST /api/v2/plugins/:name/enable` \| `.../disable` | `200 { activation }` / `200 { deactivation }` |
| removal | `DELETE /api/v2/plugins/:name` | `204` (idempotent) |
| available updates | `GET /api/v2/plugins/outdated` | `200 { items: [{ name, current, available, registry?, error? }] }` |
| an update | `POST /api/v2/plugins/update` `{name, version?, sha256?, activate?}` | `200 { outcome: "unchanged" \| "updated" }` |
| a rollback | `POST /api/v2/plugins/:name/rollback` | `200 { outcome: "rolled_back", version, previousVersion }` |
| the policy | `GET/PUT/DELETE /api/v2/settings/plugins` | `200` (applied after a restart) |

`GET /api/v2/plugins/outdated` polls the source of the lock record (for npm — the `registry` of the
record or `plugins.registry`), the `error` field of an item is a registry refusal for that plugin
(the other items are still returned). An npm installation/update goes to `plugins.registry` unless
the request specifies its own registry.

RBAC: managed — `ADMIN`; the installation/activation — also a service key with the scope
`addons:install`; `approve` and `DELETE` — only `ADMIN` (the installation approval is an
administrator's decision, §7.3). Core (standalone) — a single `requireAuth`.
The local sources (`dir`/`archive`) are forbidden in managed (`403 LOCAL_INSTALL_DISABLED`), the
network ones (`npm`/`url`) are allowed.

A runtime installation through the API requires `plugins.runtimeInstall: allow` (default `deny`).
**A hot update** (`POST /api/v2/plugins/update`) is available in standalone (core) with
`plugins.runtimeInstall: allow`: the plugin is reinstalled and reactivated without an instance
restart; the CLI operations (`synth plugin update`) still require a restart. The “Plugins” UI shows
an “update available” badge from `GET /api/v2/plugins/outdated` and an “Update” button up to the
available version.

### 9.4. Update and rollback

- The update source is taken **from the lock record**, not from the request body: `npm` → the name +
  the version (`latest` by default, the exact one is written to the lock) + the `registry` of the
  record; `local` → the directory/archive; `url` → the address + a **new mandatory** `sha256`.
- The `content_hash` matched → `unchanged` (nothing is written).
- Otherwise — an ordinary installation with the same gates (the trust is taken from the lock), the
  directory of the previous version is kept, `previous` is written to the lock — **one** step of
  rollback.
- `previous` keeps the **provenance of the version** — `ref`, `scan_verdict` and `registry` (plus the
  version, the content hash, the entry point and the installation time): `rollback` restores them
  from the snapshot instead of leaving the current version's ones (otherwise a rollback to a version
  from another registry would lose its registry).
- **Compatibility is checked on installation and update** (fail-closed, before the lock write): the
  `host` range against the instance version and `contracts` against the host contract are checked by
  the installer, not only on activation; an incompatible bundle is rejected (`plugin.host_mismatch` /
  `plugin.contract_mismatch`) and never reaches the lock.
- `rollback` swaps the current and the previous versions (therefore the rollback is reversible; "two
  versions back" is two `rollback`s). No step or no directory → `plugin.rollback_unavailable`.
- An active plugin is deactivated and activated again; `activate: false` — do not activate, not
  specified — keep the state.
- **The `enabled`/`disabled` flag survives restarts:** the enable state is stored in `plugins.json`
  (not only in the process memory); the startup activation (`activateInstalled`) respects the flag —
  a disabled plugin does not activate by itself and stays disabled until an explicit `enable`.

### 9.5. Quarantine

`caution` → the bundle goes to `quarantine/<name>@<version>/`, the lock is not written, the answer
is `202`. At the same time an **approval** is issued — bound to the content hash and valid for 24 h
(§7.3). The confirmation (`approve`) checks the approval (the window and the hash), repeats the
gates and checks the integrity; the trust is taken from `PLUGIN_INTEGRITY.json`, not guessed.
Without a confirmation the plugin is not installed — it is not in the `GET /plugins` list.

Approval refusals: an expired window → `409 plugin.approval_expired`; the bundle changed after the
approval was issued → `409 plugin.approval_stale`.

### 9.6. Deploy-time (image/PVC)

```text
plugins.deployDir/
├── synth-memory/  synth.pack + dist/index.js
└── notes/         synth.pack + dist/index.js
```

At startup the instance first **installs** the bundles from the directory (the same gates: manifest →
fail-closed → trust-floor → scan → install-policy), then activates what is installed according to
the lock. A matching version and `content_hash` → `skipped`; a failure of one bundle does not break
the others and does not bring down the startup. Symlinks are not read. A managed plugin is changed
only by a new image/redeployment (§7.4).

**Delivering the plugin into the image (ADR-161).** The bundle is not assembled locally in
`docker/plugins/`: the `docker/Dockerfile.backend` image (the `build` stage, before `COPY . .`) pulls
the package from an npm registry via `npm pack` and puts `synth.pack` + `dist/` into
`/out/deploy-plugins/synth-memory` → `/opt/synth/plugins`. The version comes from
`packages/plugin-memory/package.json` (the single source of truth) and can be overridden with
`ARG PLUGIN_MEMORY_VERSION` (`none`/`off`/`skip` — the plugin is not pulled, `/opt/synth/plugins` is
empty, the deploy installation is a no-op); the registry is `ARG PLUGIN_REGISTRY` (the default is
`https://git.itphx.ru/api/packages/itphx/npm/`). The image build needs the network; a registry secret,
if needed, is mounted into `$HOME/.npmrc` (a BuildKit secret) and never reaches the layers. The former
local staging of deploy plugins (the `docker/plugins/` layout and the staging script) is removed; the deploy script
(`synth-deploy/scripts/build-and-publish.sh`) publishes the plugin version to Gitea before building
the images (`scripts/publish-plugin.sh`, idempotent).

### 9.7. Publishing the plugin and its version (ADR-161)

The `@itphx/synth-plugin-memory` (`synth-memory`) memory plugin lives on an **independent** semver
version — it is not synchronized with the product version (`scripts/version-bump.sh` does not touch
it).

| Step | How |
|---|---|
| bump the version | `scripts/version-bump-plugin.sh <X.Y.Z>` — edits `packages/plugin-memory/package.json` and `synth.pack` (strictly greater than the current one, semver `X.Y.Z`; creates no commit) |
| the sync gate | `scripts/plugin-host-check.mjs` checks `synth.pack.version === package.json.version` (the `version_mismatch` code, exit 1) and `host` against the Synth version — `pnpm plugins:check` and CI |
| publish | `scripts/publish-plugin.sh [registry] [--tag <t>] [--dry-run] [--force] [--no-verify]` — idempotent (`pnpm view` → skip), build, publish, visibility check; the default registry is `https://git.itphx.ru/api/packages/itphx/npm/`, the token is `GITEA_NPM_TOKEN`/`GITEA_TOKEN`/`GV_GITEA_TOKEN` or the existing npm config |
| where | the plugin is published to the same 4 registries as the other packages: `scripts/publish-packages.sh` (Gitea/GitVerse/GitHub in the release job), `scripts/publish-beta.sh` (a beta — its own suffix `<plugin-version>-beta.<ts>.<sha>`), `scripts/publish.sh` (npmjs/GitVerse manually), `scripts/beta-prune.sh` (beta retention of the plugin — by its own numbering) |

The current plugin version is **0.2.0** (`synth.pack`: `host: ">=0.14.3"`; `private` and
`peerDependencies` are removed from `package.json`, `clean` and `prepack: pnpm run build` are added —
the package is published as an ordinary npm package with the built `dist/`). The plugin build is part
of `build:release` and of the release jobs in `.gitverse/workflows/release.yaml`.

---

## 10. A plugin in hybrid mode

In hybrid mode the local core and the remote server are two worlds, and a plugin must explicitly
declare which world it serves. The server policy is set by the server operator; the plugin author
only plans for it.

### 10.1. Policy shape and allowlist

The `plugins.hybrid` section in the server config and in the runtime settings (`GET/PUT/DELETE
/api/v2/settings/plugins`):

```yaml
plugins:
  hybrid:
    mode: allowlist   # off (the default) | allowlist
    allow:            # the plugin names the server allows to run
      - my-plugin
```

- `mode: 'off'` (the default) — the **server does not restrict** plugins: neither the client-side
  activation gate nor the allowlist check via a server-scoped token is applied;
- `mode: 'allowlist'` — the server restricts: only the plugins from `allow` are permitted; **an
  empty list permits nobody**.

The env override of the mode is `SYNTH_PLUGINS_HYBRID_MODE` (the list of names stays in
`config.yaml`).

### 10.2. Discovery: what the client learns about the server

| Surface | What it returns | Who reads it |
|---|---|---|
| `GET /auth/oidc-meta` (public) | the `plugins: { enabled, mode }` signal — **without the list of names** | the local core when it connects to the server |
| `GET /api/v2/settings/plugins` (authenticated) | the `hybrid: { mode, allow }` block — the full allowlist (the list comes **only** when `mode: 'allowlist'`) | the local core (a cache with a TTL) |

An old server without the `plugins` field → the client considers the policy **unknown** and works in
the cooperative mode (see §10.4). The names are not published in the public discovery on purpose:
the full allowlist is available only to an authenticated request.

### 10.3. Level 1 — cooperative (policy compliance)

The local core **before the activation** checks itself against the server policy:

- the server is reachable, the mode is `allowlist`, the plugin is not in `allow` → the activation
  is rejected with `plugin.hybrid_not_allowed` (HTTP 403, an entry in the plugin audit journal);
- the server is unreachable or the policy is unknown → **the plugin runs**, but it is marked as "not
  verified by the server" (`serverPolicy: 'unverified'` in the API, a badge in the UI; hybrid only).

The gate concerns the **activation**, not the installation: a plugin can be installed, but it can
only run if the server permits it. The key of the check is the plugin name.

**What this means for the author.** Level 1 is a compliance policy, not an enforcement: the
executable code on the client stays under the responsibility of the owner of the local contour.
The client-side enforcement is **not guaranteed** — the server cannot check that the client core
really compared itself with the policy. Level 2 provides the guarantee.

### 10.4. The cooperative marker

The `serverPolicy` status in the answer of `GET /api/v2/plugins` (and in the plugin card in the UI)
is returned **in hybrid mode only** (a local instance connected to a remote server): in standalone
without a hybrid connection and in managed the server policy is not applicable (there is nobody to
verify with), so the `serverPolicy` field is absent. In hybrid mode the values are:

| Status | Meaning |
|---|---|
| `allowed` | the server confirmed: the mode is `off` or the plugin is in the allowlist |
| `denied` | the server forbade it: the mode is `allowlist`, the plugin is not in the list (and it is not activated) |
| `unverified` | the server is unreachable or the policy is unknown — the plugin runs, but the server did not confirm it |

`unverified` is **not** a plugin error: it means that there was no server check. In the UI an
explanation about the cooperative mode is shown next to the badge.

### 10.5. Level 2 — server-scoped token (what the guarantee is)

So that a plugin can address the server, the operator issues it a **service key bound to
`plugin_id`**:

```http
POST /api/v2/plugins/token
Authorization: Bearer <admin-key>
Content-Type: application/json

{ "pluginId": "my-plugin", "scopes": ["events:ingest"], "expiresInSec": 3600 }
```

The answer — `201 { "token": "synth_svc_…", "pluginId": "my-plugin", "scopes": […], "expiresAt": … }`.
The secret is handed out **once** (at rest — sha256). It is issued by **ADMIN** (in managed) or by
the owner of the instance (in core); the scope `plugins:invoke` is always added.

The server accepts such a key **only** if the request carries a header with the same `plugin_id`:

```http
Authorization: Bearer synth_svc_…
X-Synth-Plugin-Id: my-plugin
```

Three conditions are checked (fail-closed, applied to **all** the server APIs, not only the plugin
ones):

1. the `X-Synth-Plugin-Id` header is present and matches the key's `plugin_id` — otherwise `403
   PLUGIN_ID_MISMATCH`;
2. the key has the scope `plugins:invoke` — otherwise `403 SCOPE_REQUIRED`;
3. the `plugin_id` is in the server allowlist (with `mode: 'allowlist'`) — otherwise `403
   PLUGIN_NOT_ALLOWED`.

**What this means for the author.** The token cannot be reused on behalf of another plugin, and a
key cannot be issued without the required scope: the server applies the policy itself. Level 3
(attestation — an integrity check of the client) is not part of the layer's scope.

---

## 11. Contract versioning

The Extension API contract is versioned by **semver major**:

- `contracts.extensionApi` — the range of the contract version the plugin was built against. The
  host declares the version `1.0.0`; the plugin writes `^1`. The major is compared.
- **The major changes only on incompatibility**: the removal/renaming of a field, a change in the
  semantics of a verdict, a change of the DTO shape, a tightening of what is mandatory. New optional
  fields, additional points and additive changes — a minor/patch, the major is untouched.
- `host` — an independent range of Synth versions: it answers the question "in which core was this
  verified", while `contracts` answers "on which contract the code is written".

**The deprecation window (fixed in ADR-090).** The major `N` continues to be accepted by the host
for **at least 3 minor core releases and at least 90 days** after the release of the major `N+1`
(which comes later); during that period the host supports both majors, and a warning about the
outdated contract is written to the journal/documentation. The owner's decision is recorded in
ADR-090 §9.

**What to do on `plugin.contract_mismatch`:**

1. look at the actual values in the refusal message (`expected`/`actual`);
2. update `contracts.extensionApi` to the supported major (`^1`) and rebuild the bundle;
3. if the plugin is already incompatible with the current API — release a new major version of the
   plugin; do not try to "fit" the manifest without changing the code.

`plugin.host_mismatch` is the same, but about `host`: widen the range only after verifying on the
new core version. The instance operator can add an exact version to the exceptions file
(`plugins.exactHostExceptions`, one version per line, `#` — a comment) — that is an emergency
workaround, not the norm for an author.

---

## 12. Error reference

The reason codes are `PLUGIN_AUDIT_REASONS` (`packages/shared/src/types/plugin-audit.ts`), 31 values.
A code is visible in the API answer (`reason`), in the plugin journal
(`GET /api/v2/plugins/audit` or the file `{dataDir}/audit/plugins.jsonl`) and
in the CLI stderr.

### 12.1. Installation and source

| Code | What it means | What the author should do |
|---|---|---|
| `plugin.source_unavailable` | the source did not deliver a bundle: no path/directory, the archive was rejected (a symlink, `..`, the limits), npm without SRI/unavailable, a URL without a pin/a hash mismatch | check the path and the kind of the source, for npm — the presence of `dist.integrity`, for a URL — `--sha256`; locally it is a `400`, for the network — a `502` |
| `plugin.manifest_invalid` | `synth.pack` was not parsed or did not pass `validatePackManifest` | read the text: most often an empty `provides`, `tier: stable`, an unknown phase, `trust.level` above `trusted`, an extra field in `provides` |
| `plugin.remote_entry_missing` | `mode: "remote"`, but the bundle has no `dist/server.js` | build the server entry point or switch the mode to `inline`/`both` |
| `plugin.integrity_mismatch` | the contents of the installed bundle changed after the installation | reinstall the bundle; do not edit the files in `installed/…` |
| `plugin.integrity_unverifiable` | the expected hash is there, but there is nothing to check it against (no files) | install from a source/archive, not from a "half-built" directory |
| `plugin.approval_required` | the verdict is `caution` — an `approve` is needed | check the scan findings (`synth plugin scan`), then confirm the installation |
| `plugin.approval_expired` | the approval has expired: the 24-hour window from the moment of issuance is over (§7.3) | install the bundle again (`install`) and approve it again |
| `plugin.approval_stale` | the bundle in the quarantine changed after the approval was issued (the content hash does not match) | install the required bundle again — the approval does not apply to the old contents |
| `plugin.scan_rejected` | the verdict is `dangerous` (or the scanner failed — fail-closed) | eliminate the findings (`child_process`/`eval`/reading secrets/an executable binary) |

### 12.2. Trust and policy

| Code | What it means | What the author should do |
|---|---|---|
| `plugin.trust_below_floor` | the trust level is below `plugins.trustFloor` (default `trusted`) | publish an entry with the correct `trust_level` or ask the operator to install it with `--trust trusted`; the manifest does not raise the trust |
| `plugin.disabled` | the plugin layer is disabled (`plugins.enabled: false`) | this is an instance setting, not a plugin error |
| `plugin.not_allowlisted` | the name is not in `plugins.allowlist` (the list is set) | ask the operator to add the name |
| `plugin.denylisted` | the name is in `plugins.denylist` | the plugin is forbidden on the instance |
| `plugin.runtime_install_denied` | the installation during runtime is forbidden (`plugins.runtimeInstall: deny`) | use the deploy-time/CLI or enable `allow` |
| `plugin.scan_disabled_with_execution` | the scan is disabled while the execution is enabled — fail-closed | this is the instance policy: executable code must be scanned |
| `plugin.execution_disabled` | the execution of the plugin code is disabled (`plugins.executionEnabled: false`) | turn the key on and restart the instance |
| `plugin.managed_readonly` | the plugin was delivered by the deployment, the removal/update is forbidden | change the version by an image/a directory (`deployDir`) |
| `plugin.hybrid_not_allowed` | the server hybrid policy forbids the plugin from running (`plugins.hybrid.mode: allowlist`, the name is not in `plugins.hybrid.allow`) | ask the server operator to add the plugin name to the allowlist; locally the code appears only in the hybrid mode |

### 12.3. Activation, loading, contributions

| Code | What it means | What the author should do |
|---|---|---|
| `plugin.not_found` | there is no lock record | install the plugin |
| `plugin.not_active` | there is nothing to deactivate | check `list`/`GET /plugins` |
| `plugin.already_active` | a repeated activation | `disable` first, if a re-activation is needed |
| `plugin.contract_mismatch` | an incompatible major of `contracts.extensionApi` | bring `contracts` in line with the host's API (§11) |
| `plugin.host_mismatch` | the Synth version is outside `host` | widen `host` after verifying, or update the plugin |
| `plugin.loader_unavailable` | the loader is unavailable or the loading failed (no `rootDir`, the file is outside the directory, not `.js`/`.mjs`, > 8 MiB, an `import()` error), and also an exception from `apply()` | check the entry point and its location; `apply()` must not throw |
| `plugin.module_invalid` | the module was loaded, but did not provide `apply` | use one of the three module forms (§5.1) |
| `plugin.provides_mismatch` | what was declared in `provides` did not match the actual registrations (or vice versa) | synchronize the manifest and the code; see §4.4 |
| `plugin.disposer_failed` | a disposer failed during the deactivation (the others were executed) | a disposer must be idempotent and must not throw |
| `plugin.rollback_unavailable` | there is no `previous` step or no directory of the previous version | a rollback is possible only after an `update`; otherwise install the needed version |

### 12.4. Filter decisions (`plugin_filter.*`)

| Code | Where | What it means | What the author should do |
|---|---|---|---|
| `plugin_filter.denied` | the plugin journal + the gateway audit | a trusted filter blocked the call | expected when it triggers; check `reason`/`code` |
| `plugin_filter.deny_downgraded` | the plugin journal + the gateway audit | a blocking verdict was downgraded: the plugin has no right to veto (trust < `trusted`) | obtain the trust from the source/registry — that is not a plugin setting |
| `plugin_filter.unavailable` | the plugin journal + the gateway audit | the filter crashed or did not fit into the budget | reduce the work in `inspect`, increase `timeoutMs`, check that the `fan` calls do not block the event loop |
| `plugin_filter.allowed` | only the gateway audit | the call was passed through | — |
| `plugin_filter.timeout` / `.error` | only the gateway audit | the budget expired / an exception or an unknown verdict | the same + check the shape of the `verdict` |
| `plugin_filter.redact_unsupported` | only the gateway audit | `redact` in `pre_request` is not supported | use `deny` or mask the data before the call |
| `plugin_filter.buffering_required` | only the gateway audit | `deny`/`redact` in `post_response` are rejected (no buffering) | `post_response` — observation only |
| `plugin_filter.redact_invalid` | only the gateway audit | `redactedTexts` is not an array of strings of the same length — fail-closed `deny` | return an array of the same length |

The mapping of the reasons to HTTP is the single table `PLUGIN_REASON_HTTP`
(`packages/core/src/server/routes/plugins.ts`): `400` — `manifest_invalid`, `contract_mismatch`,
`host_mismatch`, `module_invalid`, `provides_mismatch`, a local `source_unavailable`; `403` —
`trust_below_floor`, `disabled`, `not_allowlisted`, `denylisted`, `runtime_install_denied`,
`scan_disabled_with_execution`, `managed_readonly`, `hybrid_not_allowed`; `404` — `not_found`,
`not_active`; `409` — `scan_rejected`, `integrity_mismatch`, `integrity_unverifiable`,
`execution_disabled`, `rollback_unavailable`, `approval_expired`, `approval_stale` (an invalid
approval — a state conflict, §7.3); `202` — `approval_required`; `500` —
`loader_unavailable`, `disposer_failed`; `502` — a network `source_unavailable`.

### 12.5. Facade service errors

These codes are **not** from `PLUGIN_AUDIT_REASONS`: they never appear in the plugin journal
or in an API response. They are the errors that the **plugin itself** receives when it calls a
facade service (`facade.embed`); they have a `code` field (`PluginFacadeError`).

| Code | What it means | What the author should do |
|---|---|---|
| `plugin.embed_limit` | the call limit is exceeded: more than 64 texts, a text longer than 8 000 characters, or more than 64 000 characters in total | split the request into parts; the check runs **before** the provider is called |
| `plugin.embedding_not_configured` | embeddings are not configured: there is no `plugins.embeddingProvider` and no `opts.provider` was passed | ask the operator to set the provider/model or pass them in the call; or degrade (the memory service of §4.5 works without embeddings) |
| `plugin.embed_unavailable` | the embedding service is not wired in this instance | degrade: `facade.embed` is always present, but a host without the gateway does not serve it |
| `plugin.embed_invalid_result` | the provider returned a number of vectors different from the number of texts, or vectors of different lengths | this is a provider/configuration problem, not a plugin one; retrying makes no sense |

Provider errors themselves arrive **as is** (not wrapped) — the plugin sees the reason.

A refused write with a secret (the memory port secret policy, §4.5) carries the
`MEMORY_SECRET_REJECTED` code: the message says the text contains a secret, with no value in it —
the model learns not to store secrets.

---

## 13. Publishing

The extension registry is a separate repository, **`synth-registry`** (the entries in `entries/`, the
common index `index.json` for all the extension classes). The showcase is **`synth-market`** (a
static site on top of the index).

### 13.1. The registry entry

Copy `synth-registry/templates/entry.yml` to `entries/<owner>__<repo>.yml` and fill it in. What
matters for a plugin:

| Field | Value |
|---|---|
| `kind` | `plugin` |
| `name` | the plugin name (it matches `synth.pack.name`) |
| `version` | the version of the published bundle |
| `trust_level` | `community` (the default) / `verified` / `trusted` / `builtin`. **This is the source of truth** for the actual trust when installing from the registry |
| `identifier` | `<owner>/<repo>` (for a monorepo sub-package — `<owner>/<repo>#packages/<name>`) |
| `source` | the delivery channel (`npm`, `github`, `registry`, …) |
| `install.command` | the command the showcase will show; for a plugin the default is `synth plugin install <name>` |
| `extra.provides` | for a plugin it makes sense to list `tools`/`promptBlocks`/`llmFilters` (a free form) |
| `extra.compatibility.contracts` | `extensionApi: "^1"` — the same as in the manifest |
| `extra.docs` / `extra.changelog` | links to the documentation and to the history |

The `trust_level` of the entry is not raised by the manifest: when installing from the registry the
actual level is taken from here. The claim in the manifest (`trust.level`) is only an upper bound.

### 13.2. The install command on the showcase

The showcase builds the default command **taking `kind` into account**:

- `kind: "plugin"` → `synth plugin install <name>` (the CLI accepts a path, a `.tgz`, an npm name
  or an https URL; the version is pinned by the `--version` flag, a URL — by the mandatory
  `--sha256`);
- the other classes → the previous command (`synth addons install <name>@<version>`).

An explicit `extra.install.command` in the entry has priority over the default command — if the
plugin is published from an archive or over a URL, put the exact command with the pin there.

### 13.3. Entry requirements

- `kind: plugin` matches the `synth.pack.kind` of the published bundle;
- the version in the entry matches the `synth.pack.version` (otherwise the user gets one number on
  the showcase and another in `plugin list`);
- the `provides` of the entry does not promise what is not in the manifest;
- the repository contains `synth.pack` and the built `dist/` (or a release archive with them);
- the license is specified (SPDX; without a public one — `UNLICENSED` + `licenseNote`);
- `description` — both locales (`ru`/`en`), without the degrees of comparison.

### 13.4. The registry entry schema

The shape of a registry entry (`schema/catalog-entry.schema.json`) and of the
manifest (`schema/pack-manifest.schema.json`) are **derived from the contract**:
`catalogEntrySchema` and `packManifestSchema` from `@itphx/synth-shared`
(`packages/shared/src/types/catalog.ts` and `packages/shared/src/types/pack.ts`).

The schema is **generated automatically — never edit it by hand**: the catalog
CI (`synth-registry`, the "Rebuild the catalog schema" job) takes the contract
from the latest published `@itphx/synth-shared`, rebuilds `schema/` and commits
the result into `master` with a bot commit. A contract change in the monorepo
(for example, a new field in the manifest) reaches the catalog on its own —
with the next package release.

If the required `@itphx/synth-shared` version is not published yet, the rebuild
is skipped with an explicit message in the job log: the schema in force stays
valid and the job never breaks a release.

---

## 14. Author checklist

Before publishing:

- [ ] `synth.pack`: `kind: "plugin"`, `name`/`version`/`description`, `host` and
      `contracts.extensionApi` are set;
- [ ] `provides` **exactly** matches the registrations (the block keys, the filter ids, the local
      tool names);
- [ ] the blocks: the keys are `plugin.<name>.*`, the tiers are only `context`/`volatile`,
      `order ≥ 100`;
- [ ] the filters: the `phase` is valid, the `failMode` is chosen deliberately, `inspect` fits into
      `timeoutMs`, `deny` is not the only mechanism (it does not work on `community`);
- [ ] the tools: local names without `plugin_`, non-empty capabilities without `mcp`/`runtime`, a
      `jsonSchema` is set, the errors are `{ isError: true }`, not exceptions;
- [ ] the bundle is self-contained: no runtime imports of `@itphx/*`, no `node_modules`, the entry
      point is ≤ 8 MiB, the build is ESM;
- [ ] `synth plugin scan ./my-plugin` — `safe` (or `caution` with an understanding of why);
- [ ] the integration test (§8.2) is green: the activation, the block, the filter, the tool, the
      deactivation with no leftovers;
- [ ] verified on a live instance: the block in `GET /sessions/:id/prompt`, the tool is called, the
      `audit/plugins.jsonl` journal has no unexpected codes;
- [ ] the registry entry: `kind: plugin`, an honest `trust_level`, `extra.provides` and
      `extra.compatibility.contracts` are filled in, `install.command` (if needed) with a pin;
- [ ] the version is raised (semver), the changelog is updated, the license is specified.

---

## See also

- ADR-090 — Extension API v1: the canonical decision on the plugin layer.
- [API_V2.md](./API_V2.md) §5.36 — the HTTP surface of the plugins.
- The "Plugins" section of the maintenance runbook (`docs/MAINTENANCE.md`, Russian) — operations:
  installation, diagnostics, deploy.
- [CONFIGURATION.md](./CONFIGURATION.md) §"Plugins (`plugins.*`)" — the keys and the defaults.
- ADR-036 — the LLM gateway (why `post_response` only observes).
- ADR-070 — the prompt assembly and the block tiers.
- ADR-029 — the permission layer for the tools.
- PROP-068 — the trust model, the install policy, the scanner, the registry.
- ADR-099 — the egress, TLS/CA and the proxy for the plugin's network calls.
