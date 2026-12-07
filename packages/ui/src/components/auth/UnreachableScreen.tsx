import { useState } from 'react'
import { useAuthStore } from '@/stores/authStore'
import { useI18n } from '@/lib/i18n'
import { SynthLogo } from '@/components/ui'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { StorageDiagnosticsList } from '@/components/storage/StorageDiagnostics'

/**
 * Экран «Сервер недоступен» вместо формы входа.
 *
 * Сетевой сбой/таймаут не означает «гость»: на managed/OIDC-инстансе форма
 * входа выбрала бы ветку «API ключ» и разлогинила пользователя визуально.
 * Карточка — тот же кит, что у `LoginForm` (концентричные радиусы, ring,
 * лого), поэтому переход между экранами не «прыгает».
 *
 * A3: этот экран — единственный, что видит человек, если процесс завершился по
 * коду 69 (БД недоступна на старте, ADR-098) или упал: REST не отвечает вовсе,
 * `/health` тоже. Поэтому здесь есть не только «Повторить», но и подсказки
 * диагностики (журнал, `synth doctor`, `docker compose ps`) — иначе экран
 * сообщал только «не отвечает» и не давал ни одной зацепки.
 *
 * Аддендум ADR-123 (2026-12-07): «недоступен» — не всегда правда. Сервер мог
 * отвечать, а мёртвой была только сессия (`401`/`403` от `/auth/status` теперь
 * ведут в `guest` сразу, но экран мог остаться от прошлой попытки). Поэтому
 * здесь есть «Войти заново» (`forceGuest`) — выход из тупика без перезагрузки
 * страницы, и факты последней проверки (когда был ответ, чем закончился отказ).
 */

/** Время последнего успешного ответа — в часовом поясе браузера. */
function formatContactTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleTimeString()
}

export const UnreachableScreen = () => {
  const { t } = useI18n()
  const retry = useAuthStore((s) => s.retry)
  const forceGuest = useAuthStore((s) => s.forceGuest)
  const isLoading = useAuthStore((s) => s.isLoading)
  const lastStatusFailure = useAuthStore((s) => s.lastStatusFailure)
  const lastStatusSuccessAt = useAuthStore((s) => s.lastStatusSuccessAt)
  const [showDiagnostics, setShowDiagnostics] = useState(false)

  // Диагностика — только факты, которые есть: без данных строк не показываем.
  const lastContact = lastStatusSuccessAt ? formatContactTime(lastStatusSuccessAt) : null
  const failureDetail = lastStatusFailure
    ? [
        lastStatusFailure.status !== undefined ? `HTTP ${lastStatusFailure.status}` : null,
        lastStatusFailure.code ?? null,
      ]
        .filter((part): part is string => Boolean(part))
        .join(' · ')
    : ''

  return (
    <div
      className="login-screen viewport-min-h flex items-center justify-center bg-background"
      data-testid="auth-unreachable"
    >
      <div className="relative my-auto w-full max-w-md rounded-xl bg-card p-8 ring-1 ring-foreground/10 shadow-xl">
        <div className="pointer-events-none absolute inset-x-0 top-0 h-0.5 rounded-t-xl bg-gradient-to-r from-transparent via-primary/70 via-30% to-transparent" />
        <div className="flex flex-col items-center gap-4 mb-8">
          <div className="relative isolate">
            <div
              className="pointer-events-none absolute inset-0 -z-10 rounded-full bg-primary/20 blur-2xl"
              aria-hidden="true"
            />
            <SynthLogo variant="brand" width={88} height={88} />
          </div>
          <h1 className="text-2xl font-bold text-foreground">{t('auth.unreachable.title')}</h1>
          <p className="text-sm text-muted-foreground text-center">{t('auth.unreachable.message')}</p>
        </div>

        <div className="flex items-center gap-2 p-3 rounded-lg bg-status-warning/10 text-status-warning text-sm">
          <Icon name="error-warning" className="size-4 shrink-0" />
          {/* Причина, а не текст баннера связи: «Восстанавливаем соединение…»
              здесь читалось как обещание, хотя экран — про отказ проверки входа. */}
          <span className="min-w-0 break-words">{t('auth.unreachable.hint')}</span>
        </div>

        <button
          type="button"
          onClick={() => void retry()}
          disabled={isLoading}
          className="mt-4 w-full px-4 py-2.5 rounded-lg font-medium text-primary-foreground bg-primary hover:bg-primary/90 shadow-lg shadow-primary/25 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {isLoading ? t('common.loading') : t('auth.unreachable.retry')}
        </button>

        {/* Выход из тупика: сервер отвечает, но сессия мертва — экран «недоступен»
            держал бы человека без формы входа (ADR-123, аддендум 2026-12-07). */}
        <Button
          variant="outline"
          onClick={() => forceGuest()}
          disabled={isLoading}
          data-testid="auth-unreachable-relogin"
          className="mt-2 w-full"
        >
          {t('auth.unreachable.relogin')}
        </Button>

        {(lastContact || failureDetail) && (
          <div className="mt-3 space-y-1 text-xs text-muted-foreground" data-testid="auth-unreachable-facts">
            {lastContact && (
              <p data-testid="auth-unreachable-last-contact">
                {t('auth.unreachable.lastContact', { time: lastContact })}
              </p>
            )}
            {failureDetail && (
              <p data-testid="auth-unreachable-last-failure">
                {t('auth.unreachable.lastFailure', { detail: failureDetail })}
              </p>
            )}
          </div>
        )}

        {/* Причина «нет ответа» почти всегда одна из двух: сервер не поднялся
            (журнал/`synth doctor`) или недоступна БД (процесс выходит с кодом 69). */}
        <div className="mt-4">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setShowDiagnostics((v) => !v)}
            aria-expanded={showDiagnostics}
            data-testid="auth-unreachable-diagnostics-toggle"
            className="w-full"
          >
            {showDiagnostics ? t('storage.diagnostics.hide') : t('storage.diagnostics.action')}
          </Button>
          {showDiagnostics && (
            <div className="mt-3 rounded-lg border border-border/60 p-3" data-testid="auth-unreachable-diagnostics">
              <StorageDiagnosticsList />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
