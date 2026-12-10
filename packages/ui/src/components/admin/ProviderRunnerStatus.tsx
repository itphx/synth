import { Icon } from '@/components/icon/Icon'
import type { ProviderStatus } from '@/lib/api/providers'
import { useI18n } from '@/lib/i18n'
import { formatDateTime } from '@/lib/formatDate'
import { formatBytes } from '@/lib/providerAdvanced'
import { cn } from '@/lib/utils'
import { Button } from '../ui/button'

export interface ProviderRunnerStatusProps {
  /** Последний известный статус (`undefined` — ещё не запрашивали). */
  status?: ProviderStatus
  /** Идёт запрос статуса — кнопка «Обновить» занята. */
  loading?: boolean
  /** Текст отказа запроса (сеть/таймаут), уже понятный человеку. */
  error?: string
  onRefresh: () => void
}

/**
 * Блок «Загружено сейчас» карточки провайдера: что держит в памяти локальный
 * раннер (ADR-117, `GET /providers/:name/status`).
 *
 * Три состояния — **не ошибки**: `unknown` (раннер не отвечает), `unsupported`
 * (статус у этого провайдера не применим) и пустой список (модель поднимется при
 * первом запросе). Опроса нет: статус запрашивается при открытии панели и по
 * кнопке «Обновить» — иначе каждый рендер дёргал бы раннер.
 */
export function ProviderRunnerStatus({
  status,
  loading = false,
  error,
  onRefresh,
}: ProviderRunnerStatusProps) {
  const { t, locale } = useI18n()

  const loaded = status?.loaded ?? []
  const unknown = status?.unknown === true
  const unsupported = status?.unsupported === true

  return (
    <div
      className="mt-2 min-w-0 rounded-lg border border-border/60 bg-background/60 px-2.5 py-2"
      data-testid="provider-runner-status"
      data-state={unknown ? 'unknown' : unsupported ? 'unsupported' : loaded.length > 0 ? 'loaded' : 'empty'}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <Icon name="cpu" className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="text-xs font-medium text-foreground min-w-0 break-words">
            {t('admin.providers.runner.title')}
          </span>
          {!unknown && !unsupported && status !== undefined && (
            <span
              className="px-1.5 py-0.5 rounded text-[0.625rem] font-medium bg-secondary text-secondary-foreground"
              data-testid="provider-runner-count"
            >
              {t('admin.providers.runner.running', { count: status.running })}
            </span>
          )}
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={onRefresh}
          disabled={loading}
          aria-busy={loading || undefined}
          data-testid="provider-runner-refresh"
          className="shrink-0"
        >
          {loading && <Icon name="loader-2" className="size-3.5 animate-spin" />}
          {t('admin.providers.runner.refresh')}
        </Button>
      </div>

      {/* Отказ запроса — не «авария»: раннер может быть просто выключен. */}
      {error && (
        <p
          className="mt-1 text-xs text-muted-foreground min-w-0 break-words"
          data-testid="provider-runner-error"
        >
          {error}
        </p>
      )}

      {!error && unknown && (
        <p className="mt-1 text-xs text-muted-foreground min-w-0 break-words" data-testid="provider-runner-unknown">
          {t('admin.providers.runner.unknown')}
        </p>
      )}

      {!error && unsupported && (
        <p
          className="mt-1 text-xs text-muted-foreground min-w-0 break-words"
          data-testid="provider-runner-unsupported"
        >
          {t('admin.providers.runner.unsupported')}
        </p>
      )}

      {!error && !unknown && !unsupported && status !== undefined && loaded.length === 0 && (
        <p className="mt-1 text-xs text-muted-foreground min-w-0 break-words" data-testid="provider-runner-empty">
          {t('admin.providers.runner.empty')}
        </p>
      )}

      {!error && !unknown && !unsupported && loaded.length > 0 && (
        <ul className="mt-1.5 flex flex-col gap-1 min-w-0" data-testid="provider-runner-models">
          {loaded.map((model) => (
            <li
              key={model.model}
              className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 min-w-0 text-xs"
              data-testid="provider-runner-model"
            >
              <span className="min-w-0 break-all font-mono text-foreground">{model.model}</span>
              <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 min-w-0 text-muted-foreground">
                <span data-testid="provider-runner-model-vram">
                  {t('admin.providers.runner.vram', { size: formatBytes(model.sizeVram) })}
                </span>
                <span
                  className={cn('min-w-0 break-words')}
                  data-testid="provider-runner-model-expires"
                  title={model.expiresAt || undefined}
                >
                  {model.expiresAt
                    ? t('admin.providers.runner.expiresAt', {
                      time: formatDateTime(model.expiresAt, locale),
                    })
                    : t('admin.providers.runner.expiresUnknown')}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}

      {status === undefined && !error && (
        <p
          className="mt-1 text-xs text-muted-foreground min-w-0 break-words"
          data-testid="provider-runner-idle"
        >
          {t('admin.providers.runner.notRequested')}
        </p>
      )}
    </div>
  )
}
