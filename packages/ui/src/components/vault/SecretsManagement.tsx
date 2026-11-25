import { useEffect, useState } from 'react'
import type { VaultSecretMeta, VaultSecretScopeRef } from '@itphx/synth-shared'
import { useI18n } from '@/lib/i18n'
import { useNotification } from '@/hooks/useNotification'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { secretsErrorMessage, useSecretsStore } from '@/stores/secretsStore'

/** Скоуп вкладки «Управление»: сводка и ссылки относятся к instance-записям. */
const INSTANCE_SCOPE: VaultSecretScopeRef = { scope: 'instance', projectId: null }

/** Статусы doctor, для которых есть подпись (неизвестный — показывается как есть). */
const DOCTOR_STATUS_KEYS = new Set(['ok', 'warn', 'fail', 'skipped'])

/** Источники мастер-ключа, для которых есть подпись (`env`/`config`/`file`/`none`). */
const MASTER_KEY_SOURCE_KEYS = new Set(['env', 'config', 'file', 'none'])

export interface SecretsManagementProps {
  /**
   * Ротация мастер-ключа — **только ADMIN** (PROP-145): `AUDITOR` видит сводку,
   * но не кнопку. Право всё равно проверяет сервер.
   */
  canRotateMasterKey: boolean
  /** Instance-секреты — источник выбора «используется в». */
  items: VaultSecretMeta[] | null
  testIdPrefix: string
}

/**
 * PROP-145: вкладка «Управление» — состояние vault и ротация мастер-ключа.
 *
 * Сводка (`GET /secrets/status`): счётчики по скоупам, источник мастер-ключа
 * (`env`/`config`/`file`/`none`, значения ключа в ответе нет), проверка
 * `vault-secrets` из `synth doctor` и адреса записей с незашифрованным
 * материалом.
 *
 * Ротация — необратимая операция: подтверждение диалогом, запрос
 * `{confirm: true}`. В БД-контуре сервер отвечает `409 ROTATION_UNSUPPORTED` —
 * это сообщение показывается как есть (лечение — CLI `synth secrets rotate`).
 */
export function SecretsManagement({
  canRotateMasterKey,
  items,
  testIdPrefix,
}: SecretsManagementProps) {
  const { t } = useI18n()
  const { notify } = useNotification()

  const status = useSecretsStore((s) => s.status)
  const statusLoading = useSecretsStore((s) => s.statusLoading)
  const statusError = useSecretsStore((s) => s.statusError)
  const fetchStatus = useSecretsStore((s) => s.fetchStatus)
  const rotateMasterKey = useSecretsStore((s) => s.rotateMasterKey)
  const revision = useSecretsStore((s) => s.revision)

  const refs = useSecretsStore((s) => s.refs)
  const fetchRefs = useSecretsStore((s) => s.fetchRefs)

  const [confirmRotate, setConfirmRotate] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [rotateError, setRotateError] = useState<string | null>(null)
  const [rotateResult, setRotateResult] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState('')

  useEffect(() => {
    void fetchStatus()
  }, [revision, fetchStatus])

  const selected = (items ?? []).find((item) => item.id === selectedId) ?? null
  useEffect(() => {
    if (!selectedId) return
    void fetchRefs(INSTANCE_SCOPE, selectedId)
  }, [selectedId, revision, fetchRefs])

  const handleRotate = async () => {
    setRotating(true)
    setRotateError(null)
    setRotateResult(null)
    try {
      const result = await rotateMasterKey()
      const text = t('secrets.manage.rotateDone', {
        rotated: result.rotated,
        skipped: result.skipped,
      })
      setRotateResult(text)
      notify({ text, type: 'success', category: 'system' })
    } catch (err) {
      // `409 ROTATION_UNSUPPORTED` и прочие отказы — понятным текстом по коду.
      setRotateError(secretsErrorMessage(err))
    } finally {
      setRotating(false)
    }
  }

  const doctorStatus = status?.doctor.status ?? ''
  const doctorLabel = DOCTOR_STATUS_KEYS.has(doctorStatus)
    ? t(`secrets.manage.doctor.${doctorStatus}`)
    : doctorStatus
  const masterKeySource = status?.masterKeySource ?? ''
  const masterKeySourceLabel = MASTER_KEY_SOURCE_KEYS.has(masterKeySource)
    ? t(`secrets.manage.masterKeySource.${masterKeySource}`)
    : masterKeySource

  return (
    <div className="space-y-3 min-w-0" data-testid={testIdPrefix}>
      <div className="space-y-2 rounded-lg border border-border/60 bg-surface-inset p-3 min-w-0">
        <p className="text-sm font-medium text-foreground">{t('secrets.manage.statusTitle')}</p>

        {statusLoading && !status && (
          <div className="py-2 text-center text-xs text-muted-foreground">{t('common.loading')}</div>
        )}

        {statusError && (
          <div
            role="alert"
            data-testid={`${testIdPrefix}-status-error`}
            className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive"
          >
            {statusError}
          </div>
        )}

        {status && (
          <div className="space-y-1 text-[0.6875rem] text-muted-foreground min-w-0">
            <div className="min-w-0 break-words" data-testid={`${testIdPrefix}-counts`}>
              {t('secrets.manage.counts', {
                instance: status.counts.instance,
                projects: status.counts.projects,
              })}
            </div>
            <div className="min-w-0 break-words" data-testid={`${testIdPrefix}-master-key`}>
              {t('secrets.manage.masterKeySource')}: {masterKeySourceLabel}
            </div>
            <div className="min-w-0 break-words" data-testid={`${testIdPrefix}-doctor`}>
              {t('secrets.manage.doctor')}: {doctorLabel}
              {status.doctor.detail ? ` — ${status.doctor.detail}` : ''}
            </div>
            <div className="min-w-0 break-words" data-testid={`${testIdPrefix}-plaintext`}>
              {t('secrets.manage.plaintext')}:{' '}
              {status.plaintextFindings.length === 0
                ? t('secrets.manage.plaintextNone')
                : status.plaintextFindings.join(', ')}
            </div>
          </div>
        )}
      </div>

      <div className="space-y-2 rounded-lg border border-border/60 bg-surface-inset p-3 min-w-0">
        <p className="text-sm font-medium text-foreground">
          {t('secrets.manage.rotateMasterKey')}
        </p>
        <p className="text-[0.6875rem] text-muted-foreground min-w-0 break-words">
          {t('secrets.manage.rotateMasterKeyHint')}
        </p>

        {canRotateMasterKey ? (
          <Button
            variant="outline"
            onClick={() => {
              setRotateError(null)
              setConfirmRotate(true)
            }}
            disabled={rotating}
            data-testid={`${testIdPrefix}-rotate-master-key`}
          >
            <Icon name="refresh" className="size-3.5" />
            {rotating ? t('common.saving') : t('secrets.manage.rotateMasterKey')}
          </Button>
        ) : (
          <p className="text-[0.6875rem] text-muted-foreground" data-testid={`${testIdPrefix}-readonly`}>
            {t('secrets.readonlyNotice')}
          </p>
        )}

        {rotateError && (
          <div
            role="alert"
            data-testid={`${testIdPrefix}-rotate-error`}
            className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive"
          >
            {rotateError}
          </div>
        )}

        {rotateResult && (
          <div
            role="status"
            data-testid={`${testIdPrefix}-rotate-result`}
            className="rounded-lg bg-status-success/10 p-2 text-xs text-status-success"
          >
            {rotateResult}
          </div>
        )}
      </div>

      {/* «Используется в» по выбранному instance-секрету (PROP-145 «Ссылки»). */}
      <div className="space-y-2 rounded-lg border border-border/60 bg-surface-inset p-3 min-w-0">
        <p className="text-sm font-medium text-foreground">{t('secrets.manage.usedIn')}</p>
        {items && items.length > 0 ? (
          <>
            <label className="block space-y-1 min-w-0">
              <span className="block text-xs font-medium text-foreground">
                {t('secrets.manage.usedInSelect')}
              </span>
              <select
                value={selectedId}
                onChange={(e) => setSelectedId(e.target.value)}
                aria-label={t('secrets.manage.usedInSelect')}
                data-testid={`${testIdPrefix}-used-in-select`}
                className="w-full min-w-0 rounded-lg border border-border bg-background px-3 py-1 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
              >
                <option value="">{t('secrets.manage.usedInNone')}</option>
                {items.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            {selected && (
              <div className="min-w-0" data-testid={`${testIdPrefix}-used-in-refs`}>
                {(refs[selected.id] ?? []).length === 0 ? (
                  <span className="text-[0.6875rem] text-muted-foreground">
                    {t('secrets.refs.empty')}
                  </span>
                ) : (
                  <ul className="flex min-w-0 flex-col gap-0.5">
                    {(refs[selected.id] ?? []).map((ref) => (
                      <li
                        key={`${ref.kind}:${ref.name}:${ref.scopeId ?? ''}`}
                        className="min-w-0 break-words text-[0.6875rem] text-foreground"
                      >
                        {t(`secrets.refs.kind.${ref.kind}`)}: {ref.name}
                        {ref.scopeId ? ` · ${ref.scopeId}` : ''}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </>
        ) : (
          <span className="text-[0.6875rem] text-muted-foreground">{t('secrets.empty')}</span>
        )}
      </div>

      <ConfirmDialog
        open={confirmRotate}
        onOpenChange={setConfirmRotate}
        title={t('secrets.manage.rotateConfirmTitle')}
        message={t('secrets.manage.rotateConfirmMessage')}
        confirmLabel={t('secrets.manage.rotateMasterKey')}
        variant="warning"
        icon="alert-triangle"
        confirmTestId={`${testIdPrefix}-rotate-master-key-confirm`}
        onConfirm={() => void handleRotate()}
      />
    </div>
  )
}
