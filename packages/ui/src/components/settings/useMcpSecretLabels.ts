import { useEffect, useMemo } from 'react'

import type { McpServerConfig, VaultSecretMeta, VaultSecretScopeRef } from '@itphx/synth-shared'
import { useI18n } from '@/lib/i18n'
import { secretsScopeKey, useSecretsStore } from '@/stores/secretsStore'

/**
 * PROP-145: подпись ссылки `auth.kind:'secret'` у записи реестра MCP.
 *
 * Возвращает готовую строку («секрет: <имя>») либо `null`, если ссылки нет.
 * Значение секрета в подписи появиться не может — только имя из
 * `VaultSecretMeta` (PROP-145 «метаданные наружу — никогда значение»).
 *
 * `mode: 'name'` — только имя секрета (для поля «Секрет» в подробностях
 * карточки); `null`, если ссылки нет или метаданные ещё не загружены.
 */
export type McpSecretLabelResolver = (
  auth: McpServerConfig['auth'] | undefined,
  mode?: 'label' | 'name',
) => string | null

/** Ключ скоупа в строковой сигнатуре: `instance:` либо `project:<id>`. */
const INSTANCE_SIGNATURE = 'instance:'
const PROJECT_PREFIX = 'project:'

/** Скоуп ссылки в виде ref (проектная ссылка без проекта не читается). */
function scopeRefOf(auth: McpServerConfig['auth'] | undefined): VaultSecretScopeRef | null {
  if (auth?.kind !== 'secret') return null
  if (auth.scope === 'project') {
    const projectId = (auth.projectId ?? '').trim()
    return projectId === '' ? null : { scope: 'project', projectId }
  }
  return { scope: 'instance', projectId: null }
}

/**
 * PROP-145: имена секретов для подписей в списках реестра MCP.
 *
 * Панели (админская `McpSettings` и проектный блок `ProjectMcpBlock`) получают
 * резолвер и подписывают каждую запись со ссылкой на секрет. Метаданные читаются
 * из общего стора секретов **лениво**: только для тех скоупов, на которые реально
 * ссылаются видимые записи — панели не тянут весь vault и не падают от 403 у
 * скоупа, который им не нужен. Список недоступен (нет прав, сеть) — подпись
 * нейтральная («секрет vault»), а не пустое место.
 */
export function useMcpSecretLabels(
  auths: ReadonlyArray<McpServerConfig['auth'] | undefined>,
): McpSecretLabelResolver {
  const { t } = useI18n()
  const items = useSecretsStore((s) => s.items)
  const loading = useSecretsStore((s) => s.loading)
  const errors = useSecretsStore((s) => s.error)
  const fetchSecrets = useSecretsStore((s) => s.fetchSecrets)

  // Скоупы ссылок в стабильной строковой форме: массив `auths` создаётся
  // заново на каждый рендер, поэтому зависимость эффекта — строка.
  const signature = (() => {
    const keys = new Set<string>()
    for (const auth of auths) {
      const ref = scopeRefOf(auth)
      if (!ref) continue
      keys.add(ref.scope === 'instance' ? INSTANCE_SIGNATURE : `${PROJECT_PREFIX}${ref.projectId}`)
    }
    return [...keys].sort().join(';')
  })()

  useEffect(() => {
    if (signature === '') return
    for (const key of signature.split(';')) {
      const ref: VaultSecretScopeRef = key.startsWith(PROJECT_PREFIX)
        ? { scope: 'project', projectId: key.slice(PROJECT_PREFIX.length) }
        : { scope: 'instance', projectId: null }
      const scopeKey = secretsScopeKey(ref)
      // Уже прочитано, читается или читать не дали — повтор не нужен:
      // без этой проверки неудачный запрос повторялся бы бесконечно.
      if (items[scopeKey] !== undefined || loading[scopeKey] || errors[scopeKey]) continue
      void fetchSecrets(ref)
    }
  }, [signature, items, loading, errors, fetchSecrets])

  return useMemo(() => {
    /** Метаданные по id записи (значений в них нет). */
    const byId = new Map<string, VaultSecretMeta>()
    for (const list of Object.values(items)) {
      for (const meta of list ?? []) if (!byId.has(meta.id)) byId.set(meta.id, meta)
    }
    return (auth, mode = 'label') => {
      if (auth?.kind !== 'secret' || !auth.secretId) return null
      const meta = byId.get(auth.secretId)
      if (mode === 'name') return meta?.name ?? null
      return meta
        ? t('mcp.auth.secretLabel', { name: meta.name })
        : t('mcp.auth.secretUnknown')
    }
  }, [items, t])
}
