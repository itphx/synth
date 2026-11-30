// Блокирующий экран недоступного хранилища (A3).
//
// Зачем: при недоступной БД приложение загружалось и «частично работало» —
// списки пустые (200 + пусто), действия падают с `503`. Человек не понимал ни
// причины, ни что делать. Теперь режимы `unavailable` (аварийный файловый
// фоллбек) и `recovery` (ADR-098, файловый фоллбек только на чтение) накрывают
// рабочую область карточкой: причина, с какого времени, backend, три действия
// (проверить соединение, перезапустить инстанс, диагностика).
//
// **Шапка остаётся доступной** (`.storage-overlay` в `styles/index.css`
// начинается под ней): из шапки открываются «Логи» и «Настройки» — ADMIN должен
// иметь возможность смотреть диагностику, не снимая блокировку.
//
// Режим `recovery` дополнительно можно свернуть кнопкой «Продолжить просмотр
// (только чтение)»: чтение данных БД в этом режиме и так недоступно, а смотреть
// диагностику и файловый фоллбек нужно. Мутации при этом остаются заблокированы
// (`useStorageMutationsBlocked`), а на экране висит постоянная плашка
// (`StorageBanners`).
import { useState } from 'react'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { confirm } from '@/lib/confirm'
import { useI18n } from '@/lib/i18n'
import { notifyMessage } from '@/hooks/useNotification'
import { useAuthStore } from '@/stores/authStore'
import { useStorageHealthStore } from '@/stores/storageHealthStore'
import { StorageDiagnosticsList, StorageField } from './StorageDiagnostics'

/**
 * Экран блокировки хранилища. Монтируется внутри `AuthGate` — до входа
 * (гость/`unreachable`/`checking`) он не рендерится: там своя логика экрана.
 */
export function StorageBlockingOverlay() {
  const { t } = useI18n()
  const authPhase = useAuthStore((s) => s.authPhase)
  const isAdmin = useAuthStore((s) => s.user?.roles?.includes('ADMIN') ?? false)
  const state = useStorageHealthStore((s) => s.state)
  const reason = useStorageHealthStore((s) => s.reason)
  const since = useStorageHealthStore((s) => s.since)
  const backend = useStorageHealthStore((s) => s.backend)
  const fallbackDir = useStorageHealthStore((s) => s.fallbackDir)
  const lastOkAt = useStorageHealthStore((s) => s.lastOkAt)
  const probing = useStorageHealthStore((s) => s.probing)
  const probe = useStorageHealthStore((s) => s.probe)
  const restarting = useStorageHealthStore((s) => s.restarting)
  const restartRequested = useStorageHealthStore((s) => s.restartRequested)
  const recoveryOverlayDismissed = useStorageHealthStore((s) => s.recoveryOverlayDismissed)

  const [showDiagnostics, setShowDiagnostics] = useState(false)

  // Приоритет: сначала вход. Гость/непроверенная сессия/недоступный сервер
  // видят свои экраны (`LoginForm`/`UnreachableScreen`) — оверлей хранилища над
  // формой входа был бы бессмыслен и вводил бы в заблуждение.
  if (authPhase !== 'authenticated') return null

  const recovery = state === 'recovery'
  const blocked = state === 'unavailable' || recovery
  if (!blocked) return null
  // Единственное исключение из блокировки — свёрнутый человеком режим recovery:
  // чтение разрешено (плашка `StorageBanners` остаётся, мутации заблокированы).
  if (recovery && recoveryOverlayDismissed) return null

  const handleProbe = () => {
    void useStorageHealthStore.getState().probeConnection()
  }

  const handleRestart = async () => {
    const agreed = await confirm({
      title: t('storage.restart.confirmTitle'),
      message: t('storage.restart.confirmMessage'),
      confirmLabel: t('storage.restart.action'),
      variant: 'danger',
    })
    if (!agreed) return
    try {
      await useStorageHealthStore.getState().requestRestart()
      notifyMessage({ text: t('storage.restart.requested'), type: 'info', category: 'connection' })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      notifyMessage({ text: t('storage.restart.error', { error: detail }), type: 'error', category: 'error' })
    }
  }

  const probeText = probe
    ? probe.ok
      ? probe.latencyMs !== undefined
        ? t('storage.probe.ok', { latency: probe.latencyMs })
        : t('storage.probe.okNoLatency')
      : t('storage.probe.failed', { error: probe.error ?? '—' })
    : null

  return (
    <div
      className="storage-overlay flex items-start justify-center overflow-y-auto bg-background/80 p-4 backdrop-blur-sm"
      data-testid="storage-blocking-overlay"
      data-storage-state={state}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="storage-overlay-title"
        className="my-auto w-full max-w-xl rounded-xl bg-card p-6 ring-1 ring-foreground/10 shadow-xl"
      >
        <div className="flex items-start gap-3">
          <Icon
            name={recovery ? 'error-warning' : 'database-2'}
            className="mt-0.5 size-6 shrink-0 text-status-warning"
            aria-hidden="true"
          />
          <div className="min-w-0">
            <h2 id="storage-overlay-title" className="text-lg font-semibold text-foreground">
              {recovery ? t('storage.recovery.title') : t('storage.unavailable.title')}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {recovery ? t('storage.recovery.message') : t('storage.unavailable.message')}
            </p>
          </div>
        </div>

        <dl className="mt-4 space-y-1.5 rounded-lg bg-surface-subtle p-3">
          <StorageField label={t('storage.field.reason')} value={reason} testId="storage-field-reason" />
          <StorageField label={t('storage.field.since')} iso={since} testId="storage-field-since" />
          <StorageField label={t('storage.field.backend')} value={backend} testId="storage-field-backend" />
          <StorageField
            label={t('storage.field.fallbackDir')}
            value={fallbackDir}
            testId="storage-field-fallback-dir"
          />
          <StorageField label={t('storage.field.lastOkAt')} iso={lastOkAt} testId="storage-field-last-ok" />
        </dl>

        {probeText && (
          <div
            data-testid="storage-probe-result"
            data-ok={probe?.ok ? 'true' : 'false'}
            className={`mt-3 rounded-lg px-3 py-2 text-xs ${
              probe?.ok
                ? 'bg-status-success/10 text-status-success'
                : 'bg-status-error/10 text-status-error'
            }`}
          >
            <div>{probeText}</div>
            {probe?.hint && <div className="mt-1 opacity-90">{t('storage.probe.hint', { hint: probe.hint })}</div>}
          </div>
        )}

        {restartRequested && (
          <div className="mt-3 rounded-lg bg-status-warning/10 px-3 py-2 text-xs text-status-warning" data-testid="storage-restart-requested">
            {t('storage.restart.requested')}
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button
            variant="outline-primary"
            size="sm"
            onClick={handleProbe}
            disabled={probing}
            data-testid="storage-probe"
          >
            {probing ? t('storage.probe.checking') : t('storage.probe.action')}
          </Button>
          {/* Рестарт — привилегия ADMIN (сервер отдаёт 403 остальным): кнопку не
              показываем, чтобы не обещать недоступное действие. */}
          {isAdmin && (
            <Button
              variant="primary"
              size="sm"
              onClick={() => void handleRestart()}
              disabled={restarting}
              data-testid="storage-restart"
            >
              {restarting ? t('storage.restart.busy') : t('storage.restart.action')}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => setShowDiagnostics((v) => !v)}
            data-testid="storage-diagnostics-toggle"
            aria-expanded={showDiagnostics}
          >
            {showDiagnostics ? t('storage.diagnostics.hide') : t('storage.diagnostics.action')}
          </Button>
          {recovery && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => useStorageHealthStore.getState().dismissRecoveryOverlay()}
              data-testid="storage-recovery-continue"
              className="ml-auto"
            >
              {t('storage.readonly.continue')}
            </Button>
          )}
        </div>

        {showDiagnostics && (
          <div className="mt-3 rounded-lg border border-border/60 p-3">
            <StorageDiagnosticsList withRecoveryHint={recovery} />
          </div>
        )}
      </div>
    </div>
  )
}
