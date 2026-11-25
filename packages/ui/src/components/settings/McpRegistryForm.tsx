import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react'
import type React from 'react'

import type {
  McpServerConfig,
  VaultSecretMeta,
  VaultSecretScope,
} from '@itphx/synth-shared'
import { useI18n } from '@/lib/i18n'
import { SECRETS_INSTANCE_KEY, useSecretsStore } from '@/stores/secretsStore'
import { SelectContent, SelectItem } from '../ui/select'
import {
  SelectField,
  SettingsActions,
  SettingsSection,
  TextArea,
  TextField,
} from '../ui/settings'

// PROP-145: инлайн-форма создания секрета грузится лениво — код vault не
// попадает в чанк настроек/панели проекта (`scripts/bundle-budget.json`).
const InlineSecretCreate = lazy(() =>
  import('@/components/vault/InlineSecretCreate').then((m) => ({
    default: m.InlineSecretCreate,
  })),
)

/** PROP-145: вариант авторизации записи реестра (взаимоисключающие). */
export type McpAuthMode = 'none' | 'credential' | 'secret'

/** Режим авторизации по сохранённой ссылке `config.auth`. */
export function mcpAuthMode(auth: McpServerConfig['auth'] | undefined): McpAuthMode {
  if (auth?.kind === 'secret') return 'secret'
  if (auth?.kind === 'credential') return 'credential'
  return 'none'
}

/** Значение пункта селекта секретов: `<scope>:<secretId>` — скоуп часть выбора. */
function secretOptionValue(scope: VaultSecretScope, secretId: string): string {
  return `${scope}:${secretId}`
}

/** Разбор значения пункта селекта (`null` — битое значение). */
function parseSecretOptionValue(
  value: string,
): { scope: VaultSecretScope; secretId: string } | null {
  const sep = value.indexOf(':')
  if (sep < 0) return null
  const secretId = value.slice(sep + 1)
  if (secretId === '') return null
  return { scope: value.slice(0, sep) as VaultSecretScope, secretId }
}

export interface McpRegistryFormProps {
  title: string
  /** true — редактирование существующей записи (имя не меняется). */
  editing: boolean
  name: string
  onNameChange: (value: string) => void
  config: McpServerConfig
  onConfigChange: (patch: Partial<McpServerConfig>) => void
  /** Разрешить тип stdio (только ADMIN, ADR-071 §2.5). */
  allowStdio: boolean
  saving: boolean
  onSave: () => void
  onCancel: () => void
  /** Пояснение к полю типа (напр. «только HTTP» / «stdio — только админ»). */
  typeDescription?: string
  /**
   * PROP-145: проект записи формы. Задан — запись проектная: её секреты
   * выбираются из скоупа проекта плюс instance-секреты; не задан — запись
   * инстанса (только instance-секреты).
   */
  projectId?: string | null
  /** Доп. поля перед действиями (напр. enabledByDefault). */
  extraFields?: React.ReactNode
  /** Доп. контент рядом с действиями (напр. кнопка проверки). */
  extraActions?: React.ReactNode
}

/** Строки `KEY=value` → объект; пустые строки игнорируются. */
export function parseEnv(value: string): Record<string, string> | undefined {
  const env: Record<string, string> = {}
  for (const line of value.split('\n').filter(Boolean)) {
    const eqIdx = line.indexOf('=')
    if (eqIdx > 0) env[line.slice(0, eqIdx).trim()] = line.slice(eqIdx + 1).trim()
  }
  return Object.keys(env).length ? env : undefined
}

/** Объект env → строки `KEY=value`. */
export function formatEnv(env?: Record<string, string>): string {
  if (!env) return ''
  return Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n')
}

/** Аргументы командной строки в кавычках → строка. */
export function formatArgs(args?: string[]): string {
  return (args ?? []).map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(' ')
}

/** Аргументы в строке с кавычками → массив. */
export function parseArgs(value: string): string[] {
  const matches = value.match(/(?:[^\s"]+|"[^"]*")+/g) || []
  return matches.map((v) => v.replace(/^"|"$/g, ''))
}

/**
 * ADR-071 §2.5 / ADR-072: общая форма записи реестра MCP (имя, описание, тип,
 * URL/команда/аргументы/env, авторизация, действия). Используется админской и
 * пользовательской панелями; различия — через `allowStdio`/`projectId`/`extraFields`.
 */
export function McpRegistryForm({
  title,
  editing,
  name,
  onNameChange,
  config,
  onConfigChange,
  allowStdio,
  saving,
  onSave,
  onCancel,
  typeDescription,
  projectId = null,
  extraFields,
  extraActions,
}: McpRegistryFormProps) {
  const { t } = useI18n()

  const isStdio = config.type === 'stdio'
  // PROP-145: у stdio-коннектора транспорта-заголовков нет — секрет vault
  // подставить некуда (процесс получает только `env`), поэтому вариант скрыт.
  const secretAvailable = !isStdio
  // Показываем пункт, если он доступен либо уже выбран (запись могла быть
  // создана раньше): иначе селект показывал бы сырое значение без пункта.
  const showSecretOption = secretAvailable || config.auth?.kind === 'secret'

  const [authMode, setAuthMode] = useState<McpAuthMode>(() => mcpAuthMode(config.auth))

  /**
   * Ссылка, которую форма только что отправила сама: по ней эффект отличает
   * собственную правку от внешней (форма может переключиться на другую запись).
   */
  const emittedAuthRef = useRef<McpServerConfig['auth']>(config.auth)
  /** Сохранённая привязка внешнего доступа — при возврате режима не теряется. */
  const credentialAuthRef = useRef<McpServerConfig['auth']>(
    config.auth?.kind === 'credential' ? config.auth : undefined,
  )

  // Форма правит запись по месту: конфиг может смениться на другую запись —
  // режим следует за сохранённым `auth`, но не за собственным выбором.
  useEffect(() => {
    if (config.auth === emittedAuthRef.current) return
    emittedAuthRef.current = config.auth
    setAuthMode(mcpAuthMode(config.auth))
    if (config.auth?.kind === 'credential') credentialAuthRef.current = config.auth
  }, [config.auth])

  /** Отправить ссылку в конфиг формы (с запоминанием собственной правки). */
  const emitAuth = (auth: McpServerConfig['auth']) => {
    emittedAuthRef.current = auth
    onConfigChange({ auth })
  }

  // --- PROP-145: секреты vault выбранного скоупа ---
  const instanceItems = useSecretsStore((s) => s.items[SECRETS_INSTANCE_KEY] ?? null)
  const instanceLoading = useSecretsStore((s) => s.loading[SECRETS_INSTANCE_KEY] ?? false)
  const instanceError = useSecretsStore((s) => s.error[SECRETS_INSTANCE_KEY] ?? null)
  const projectKey = projectId ?? ''
  const projectItems = useSecretsStore((s) => (projectKey ? (s.items[projectKey] ?? null) : null))
  const projectLoading = useSecretsStore((s) =>
    projectKey ? (s.loading[projectKey] ?? false) : false,
  )
  const projectError = useSecretsStore((s) => (projectKey ? (s.error[projectKey] ?? null) : null))
  const fetchSecrets = useSecretsStore((s) => s.fetchSecrets)

  // Списки читаются только когда они нужны (режим «секрет vault») и ещё не
  // прочитаны: `loading`/`error` в условии не дают повторять запрос бесконечно.
  const needInstance =
    authMode === 'secret' &&
    secretAvailable &&
    instanceItems === null &&
    !instanceLoading &&
    !instanceError
  const needProject =
    authMode === 'secret' &&
    secretAvailable &&
    !!projectId &&
    projectItems === null &&
    !projectLoading &&
    !projectError

  useEffect(() => {
    if (needInstance) void fetchSecrets({ scope: 'instance', projectId: null })
    if (needProject && projectId) void fetchSecrets({ scope: 'project', projectId })
  }, [needInstance, needProject, projectId, fetchSecrets])

  /** Пункты селекта: проектные секреты записи, затем instance-секреты. */
  const secretOptions = useMemo(() => {
    const push = (
      out: Array<{ value: string; label: string; scope: VaultSecretScope }>,
      meta: VaultSecretMeta,
      scope: VaultSecretScope,
    ) => {
      out.push({
        value: secretOptionValue(scope, meta.id),
        // Значения секрета в подписи нет: имя, вид и скоуп (PROP-145).
        label: t('mcp.auth.secretOption', {
          name: meta.name,
          kind: t(`secrets.kind.${meta.kind}`),
          scope: t(`mcp.auth.scope.${scope}`),
        }),
        scope,
      })
    }
    const out: Array<{ value: string; label: string; scope: VaultSecretScope }> = []
    if (projectId) for (const meta of projectItems ?? []) push(out, meta, 'project')
    for (const meta of instanceItems ?? []) push(out, meta, 'instance')
    return out
  }, [projectId, projectItems, instanceItems, t])

  const selectedSecret =
    config.auth?.kind === 'secret'
      ? secretOptionValue(config.auth.scope === 'project' ? 'project' : 'instance', config.auth.secretId)
      : ''
  const secretRequired = authMode === 'secret' && selectedSecret === ''

  /** Ссылка на секрет из выбранного пункта: скоуп и проект — часть payload. */
  const handleSecretSelect = (value: string) => {
    const parsed = parseSecretOptionValue(value)
    if (!parsed) return
    emitAuth(
      parsed.scope === 'project' && projectId
        ? { kind: 'secret', secretId: parsed.secretId, scope: 'project', projectId }
        : { kind: 'secret', secretId: parsed.secretId, scope: 'instance' },
    )
  }

  /**
   * Смена вида авторизации. Ссылка называется заново: старый `secretId` не
   * переносится ни в другой вид, ни в другой скоуп (PROP-145 — иначе запись
   * тихо ссылалась бы на секрет, которого пользователь не выбирал).
   */
  const handleAuthModeChange = (value: string) => {
    const next = value as McpAuthMode
    setAuthMode(next)
    if (next === 'credential') {
      const saved = credentialAuthRef.current
      // Привязку внешнего доступа (ADR-105) делает раздел «Доступы»: без
      // сохранённой ссылки конфиг остаётся без `auth` — поведение не меняем.
      emitAuth(saved?.kind === 'credential' ? saved : undefined)
      return
    }
    // `secret` — ссылка выбирается отдельно (пустой `secretId` в конфиг не идёт).
    emitAuth(undefined)
  }

  /**
   * Секрет создан инлайн-формой: сразу подставляем его в селект (PROP-145).
   * Скоуп записи задаёт владелец формы: проектная запись — проектный секрет,
   * instance-запись — instance-секрет.
   */
  const handleSecretCreated = (meta: VaultSecretMeta) => {
    emitAuth(
      projectId
        ? { kind: 'secret', secretId: meta.id, scope: 'project', projectId }
        : { kind: 'secret', secretId: meta.id, scope: 'instance' },
    )
  }

  /**
   * Смена транспорта: `stdio` не поддерживает секрет vault — ссылка очищается
   * вместе с типом (иначе в реестре осталась бы привязка «в пустоту»).
   */
  const handleTypeChange = (value: string) => {
    const type = value as McpServerConfig['type']
    if (type === 'stdio' && config.auth?.kind === 'secret') {
      setAuthMode('none')
      emittedAuthRef.current = undefined
      onConfigChange({ type, auth: undefined })
      return
    }
    onConfigChange({ type })
  }

  /** Пояснение под селектом авторизации: почему вариант недоступен / что уходит. */
  const authDescription = !secretAvailable
    ? t('mcp.auth.stdioUnavailable')
    : authMode === 'credential'
      ? t('mcp.auth.credentialHint')
      : authMode === 'secret'
        ? t('mcp.auth.secretHint')
        : undefined

  return (
    <SettingsSection
      id="mcp-admin-form"
      title={title}
      tooltip={t('settings.help.mcpAdmin.section.mcp-admin-form')}
    >
      <TextField
        label={t('mcp.serverName')}
        tooltip={t('settings.help.mcpAdmin.serverName')}
        value={name}
        onChange={(e) => onNameChange(e.target.value)}
        disabled={editing}
        placeholder="my-server"
      />

      <TextArea
        label={t('mcp.serverDescription')}
        tooltip={t('settings.help.mcpAdmin.serverDescription')}
        value={config.description || ''}
        onChange={(e) => onConfigChange({ description: e.target.value || undefined })}
        rows={2}
        placeholder={t('mcp.serverDescriptionPlaceholder')}
      />

      <SelectField
        label={t('mcp.type')}
        description={typeDescription}
        tooltip={t('settings.help.mcpAdmin.type')}
        value={config.type}
        onValueChange={handleTypeChange}
        ariaLabel={t('mcp.type')}
      >
        <SelectContent>
          {allowStdio && <SelectItem value="stdio">{t('mcp.type.stdio')}</SelectItem>}
          <SelectItem value="http">{t('mcp.type.http')}</SelectItem>
          <SelectItem value="sse">{t('mcp.type.sse.legacy')}</SelectItem>
        </SelectContent>
      </SelectField>

      {config.type === 'stdio' && (
        <>
          <TextField
            label={t('mcp.command')}
            tooltip={t('settings.help.mcpAdmin.command')}
            value={config.command || ''}
            onChange={(e) => onConfigChange({ command: e.target.value })}
            placeholder="python или npx"
          />
          <TextField
            label={t('mcp.args')}
            tooltip={t('settings.help.mcpAdmin.args')}
            value={formatArgs(config.args)}
            onChange={(e) => onConfigChange({ args: parseArgs(e.target.value) })}
            mono
            placeholder="-y @modelcontextprotocol/server-filesystem /tmp"
          />
          <TextArea
            id="mcp-server-env"
            name="mcpServerEnv"
            autoComplete="off"
            data-1p-ignore=""
            data-lpignore="true"
            data-bwignore=""
            data-form-type="other"
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
            label={t('mcp.env')}
            tooltip={t('settings.help.mcpAdmin.env')}
            value={formatEnv(config.env)}
            onChange={(e) => onConfigChange({ env: parseEnv(e.target.value) })}
            rows={3}
            mono
            placeholder={'KEY1=value1\nKEY2=value2'}
          />
        </>
      )}

      {config.type !== 'stdio' && (
        <TextField
          label={t('mcp.url')}
          tooltip={t('settings.help.mcpAdmin.url')}
          value={config.url || ''}
          onChange={(e) => onConfigChange({ url: e.target.value })}
          placeholder="http://localhost:8765/mcp"
        />
      )}

      {/* PROP-145: авторизация коннектора — нет / внешний доступ (OAuth) / секрет vault. */}
      <SelectField
        label={t('mcp.auth.kind')}
        description={authDescription}
        tooltip={t('settings.help.mcpAdmin.auth')}
        value={authMode}
        onValueChange={handleAuthModeChange}
        ariaLabel={t('mcp.auth.kind')}
        triggerTestId="mcp-auth-kind"
        items={[
          { value: 'none', label: t('mcp.auth.none') },
          { value: 'credential', label: t('mcp.auth.credential') },
          ...(showSecretOption ? [{ value: 'secret', label: t('mcp.auth.secret') }] : []),
        ]}
      >
        <SelectContent>
          <SelectItem value="none">{t('mcp.auth.none')}</SelectItem>
          <SelectItem value="credential">{t('mcp.auth.credential')}</SelectItem>
          {showSecretOption && <SelectItem value="secret">{t('mcp.auth.secret')}</SelectItem>}
        </SelectContent>
      </SelectField>

      {authMode === 'secret' && (
        <div className="space-y-2 min-w-0" data-testid="mcp-auth-secret">
          {secretOptions.length > 0 ? (
            <SelectField
              label={t('mcp.auth.secretSelect')}
              tooltip={t('settings.help.mcpAdmin.authSecret')}
              value={selectedSecret}
              onValueChange={handleSecretSelect}
              ariaLabel={t('mcp.auth.secretSelect')}
              triggerTestId="mcp-auth-secret-select"
              items={secretOptions.map(({ value, label }) => ({ value, label }))}
            >
              <SelectContent>
                {secretOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </SelectField>
          ) : (
            <div
              className="text-xs text-muted-foreground"
              data-testid="mcp-auth-secret-empty"
            >
              {instanceLoading || projectLoading ? t('common.loading') : t('mcp.auth.secretEmpty')}
            </div>
          )}

          {(instanceError ?? projectError) && (
            <div
              role="alert"
              className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive"
              data-testid="mcp-auth-secret-error"
            >
              {instanceError ?? projectError}
            </div>
          )}

          {secretRequired && (
            <div className="text-xs text-status-warning" data-testid="mcp-auth-secret-required">
              {t('mcp.auth.secretRequired')}
            </div>
          )}

          <div className="min-w-0">
            {/* PROP-145: инлайн-создание — без модального окна; скоуп как у записи. */}
            <Suspense fallback={null}>
              <InlineSecretCreate
                scope={projectId ? 'project' : 'instance'}
                projectId={projectId}
                onCreated={handleSecretCreated}
              />
            </Suspense>
          </div>
        </div>
      )}

      {extraFields}

      <div className="flex flex-wrap items-center gap-2 min-w-0">
        {extraActions}
        <SettingsActions
          className="ml-auto"
          onSave={onSave}
          onCancel={onCancel}
          saveDisabled={!name.trim() || secretRequired}
          saving={saving}
        />
      </div>
    </SettingsSection>
  )
}
