import type { ReactNode } from 'react'

import { useI18n } from '@/lib/i18n'
import { resolveStreamErrorAction } from '@/lib/streamErrors'
import { stopReasonInfo, type StopReason } from '@/lib/stopReason'
import { ComposerBanner } from './ComposerBanner'

/**
 * Тупиковые типы живой ошибки: «Повторить» гарантированно повторит ту же
 * ошибку (контекст не влезет, бюджет вывода не вырастет, исходной реплики нет),
 * поэтому у них — действие по смыслу либо подсказка, но **никогда** повтор.
 *
 * Список — единственное место, где это решается: `resolveStreamErrorAction`
 * отвечает на другой вопрос («есть ли смысл в повторе вообще»), а здесь —
 * «какая именно кнопка у этого типа». Durable-форма (`stopReason`) сюда не
 * смотрит: у неё нет типа ошибки, только исход хода.
 */
const DEAD_END_ERROR_TYPES = new Set([
  'context_length',
  'output_limit',
  'no_user_query',
  'validation',
  'remote_auth_expired',
])

interface StreamErrorPanelProps {
  /** Сырой текст ошибки от провайдера (есть только у живой формы). */
  error?: string
  /** Тип ошибки (payload.error_type события stream.error). */
  errorType?: string
  /**
   * Durable-причина остановки последнего хода (`status.last_turn.reason`) —
   * «durable-форма» плашки: у неё нет ни текста провайдера, ни LLM-типа ошибки,
   * только исход хода с сервера.
   */
  stopReason?: StopReason
  /** Повторная отправка последнего user-сообщения (кнопка видна только для recoverable). */
  onRetry?: () => void
  /**
   * Действие повторного входа в гибрид (`remote_auth_expired`): истекла
   * серверная сессия — повтор запроса бессмысленен, нужен logout/вход заново.
   */
  onHybridLogin?: () => void
  /**
   * Сжать контекст сессии (`context_length`): повтор того же запроса упрётся в
   * то же окно модели, а компактизация — осмысленное действие.
   */
  onCompact?: () => void
  /**
   * Открыть настройки лимита вывода (`output_limit`): повтор не вырастит
   * `max_tokens`, а человек может поднять лимит в правой панели («Параметры»).
   */
  onOpenOutputSettings?: () => void
}

/**
 * Плашка финальной ошибки провайдера над полем ввода (B6).
 * Стиль/поведение — общий `ComposerBanner` (вариант `error`): `mx-auto w-4/5`,
 * палитра destructive, и **действие по смыслу типа ошибки**, а не всегда
 * «Повторить»:
 *
 * | тип                  | что показывает плашка                        |
 * |----------------------|----------------------------------------------|
 * | `context_length`     | «Сжать контекст» (`onCompact`)               |
 * | `output_limit`       | «Настроить лимит вывода» (`onOpenOutputSettings`) |
 * | `no_user_query`      | только подсказка «Напишите новое сообщение»  |
 * | `validation`         | только подсказка про запрос/вложения         |
 * | `remote_auth_expired`| «Войти в гибрид заново» (`onHybridLogin`)    |
 * | recoverable и прочие устранимые человеком | «Повторить» (`onRetry`) |
 *
 * Тупиковые типы (см. `DEAD_END_ERROR_TYPES`) «Повторить» не получают никогда:
 * такой повтор гарантированно повторил бы ту же ошибку.
 *
 * Две формы одного блока — потому что источников истины два:
 *  1. **живая ошибка** (`error`/`errorType`) — пришла событием `stream.error`
 *     этого клиента: у неё есть текст провайдера и LLM-тип, отсюда свой текст на
 *     тип, сырая подсказка, действие по смыслу и (для гибрида) повторный вход;
 *  2. **durable-проекция** (`stopReason`, ADR-118 §6) — плашка выводится из
 *     серверного исхода последнего хода (`status.last_turn.outcome === 'error'`).
 *     Событие до этого клиента могло не дойти вовсе (свежая вкладка, другое
 *     устройство без догона журнала) — тогда известна только причина остановки:
 *     ни текста провайдера, ни LLM-типа ошибки нет. Поэтому здесь один
 *     нейтральный заголовок (`chat.streamError.generic` — тот же текст, что у
 *     живой ошибки провайдера), «Повторить» — по `resumable` из общей таблицы
 *     причин (`lib/stopReason.ts`, паритет с серверным
 *     `RESUMABLE_TURN_ERROR_REASONS`), и **никакого** сырого текста/повторного
 *     входа/смысловых действий: показывать нечего (ложная деталь хуже её
 *     отсутствия). `onCompact`/`onOpenOutputSettings` в durable-форме **не
 *     используются** — выбрать действие не по чему (тип ошибки неизвестен).
 */
export function StreamErrorPanel({
  error,
  errorType,
  stopReason,
  onRetry,
  onHybridLogin,
  onCompact,
  onOpenOutputSettings,
}: StreamErrorPanelProps) {
  const { t } = useI18n()

  // Форма выбирается по наличию живого типа ошибки: живая ошибка приоритетнее
  // durable-проекции (у неё больше данных), а без `errorType` плашка может быть
  // только durable.
  const durable = !errorType && !!stopReason

  // Локализованный текст вместо сырого сообщения провайдера.
  // `auth_error` — актуальный тип ядра, `auth` — legacy (старые ядра/гибрид).
  const text = durable
    ? t('chat.streamError.generic')
    : errorType === 'context_length'
      ? t('chat.streamError.contextLength')
      : errorType === 'auth_error' || errorType === 'auth'
        ? t('chat.streamError.authFailed')
        : errorType === 'remote_auth_expired'
          ? t('router.remote_auth_expired')
          : errorType === 'provider_disabled'
            ? t('chat.streamError.providerDisabled')
            : errorType === 'model_disabled'
              ? t('chat.streamError.modelDisabled')
              // 403: провайдер закрыл доступ к модели — у ключа/тарифа свой текст.
              : errorType === 'access_denied'
                ? t('chat.streamError.accessDenied')
                // Лимит вывода: ответ срезан `max_tokens` — повтор не поможет,
                // но лимит можно поднять.
                : errorType === 'output_limit'
                  ? t('router.output_limit')
                  // Тупики tool-цепочки и ошибки запроса — не текст провайдера,
                  // а подсказка, что делать человеку.
                  : errorType === 'no_user_query'
                    ? t('chat.streamError.noUserQueryHint')
                    : errorType === 'validation'
                      ? t('chat.streamError.validationHint')
                      : t('chat.streamError.generic')

  const deadEnd = !durable && !!errorType && DEAD_END_ERROR_TYPES.has(errorType)
  const showRetry = durable
    // Durable-форма: «Повторить» осмыслен ровно у повторяемых причин (сбой
    // прогона); у лимитов и отказа кнопка вела бы к тому же пределу.
    ? (stopReason ? stopReasonInfo(stopReason).resumable : false) && !!onRetry
    // Тупиковые типы — никогда (см. `DEAD_END_ERROR_TYPES`).
    : !deadEnd && resolveStreamErrorAction(errorType ?? '') === 'retry' && !!onRetry
  const showHybridLogin = !durable && errorType === 'remote_auth_expired' && !!onHybridLogin
  // Смысловые действия тупиков: есть колбэк — есть кнопка (без колбэка плашка
  // остаётся текстом: подставлять чужое действие нельзя).
  const showCompact = !durable && errorType === 'context_length' && !!onCompact
  const showOutputSettings = !durable && errorType === 'output_limit' && !!onOpenOutputSettings

  // Сырой текст не показываем у локализованных без технической детали типов
  // (и в durable-форме его попросту нет). У `access_denied`, `output_limit` и
  // подсказок сырой ответ провайдера полезен — он и остаётся технической
  // деталью под заголовком.
  const showRawError = !durable
    && errorType !== 'context_length'
    && errorType !== 'auth_error'
    && errorType !== 'auth'
    && errorType !== 'remote_auth_expired'
    && errorType !== 'provider_disabled'
    && errorType !== 'model_disabled'

  // Кнопка действия — одной строкой с заголовком: фиксированная высота (`h-6`)
  // и `self-center` не дают ей «прыгать» вниз, когда заголовок/сырой ответ
  // провайдера переносятся на две-три строки (`items-center` у `ComposerBanner`
  // выравнивает по центру блока, `shrink-0` запрещает сжатие). Высота совпадает
  // с ритмом кнопок остальных баннеров (`py-0.5` + `text-[0.6875rem]`), но
  // задана явно — иначе высота зависела бы от переноса текста.
  const actionButton = (onClick: () => void, label: string) => (
    <button
      onClick={onClick}
      className="inline-flex h-6 shrink-0 self-center items-center justify-center rounded px-2 py-0.5 text-[0.6875rem] font-medium leading-none whitespace-nowrap bg-destructive/15 text-destructive transition-colors hover:bg-destructive/25"
    >
      {label}
    </button>
  )

  // Одно действие на плашку: приоритет — у повтора (recoverable/устранимые
  // человеком), затем смысловые действия тупиков, затем повторный вход в гибрид.
  let action: ReactNode
  if (showRetry && onRetry) {
    action = actionButton(onRetry, t('chat.streamError.retry'))
  } else if (showCompact && onCompact) {
    action = actionButton(onCompact, t('chat.streamError.compactAction'))
  } else if (showOutputSettings && onOpenOutputSettings) {
    action = actionButton(onOpenOutputSettings, t('chat.streamError.outputLimitAction'))
  } else if (showHybridLogin && onHybridLogin) {
    action = actionButton(onHybridLogin, t('chat.streamError.hybridRelogin'))
  }

  /**
   * Подробности — в свёрнутом блоке «Детали» (как у баннера автоповтора).
   *
   * Почему не строкой под заголовком (репорт владельца): заголовок уже называет
   * причину человеческим текстом («Провайдер закрыл доступ к модели (403)…»), а
   * сырой ответ провайдера под ним читался как **дубль** той же причины и
   * растягивал плашку на две строки. Техническая деталь нужна, но не постоянно.
   */
  const detailsContent = (
    <div className="space-y-0.5 text-[0.6875rem] text-muted-foreground">
      {showRawError && error && (
        <div data-testid="stream-error-raw" className="break-words">{error}</div>
      )}
      {errorType && (
        <div data-testid="stream-error-type">
          {t('chat.retry.detailsType', { type: errorType })}
        </div>
      )}
      {durable && stopReason && (
        <div data-testid="stream-error-reason">
          {t('chat.retry.detailsType', { type: stopReason })}
        </div>
      )}
    </div>
  )
  const hasDetails = (showRawError && !!error) || !!errorType || (durable && !!stopReason)

  return (
    <ComposerBanner
      variant="error"
      icon="error-warning"
      testId="stream-error-panel"
      title={text}
      action={action}
      detailsInline
      {...(hasDetails
        ? { details: { summary: t('chat.retry.details'), content: detailsContent } }
        : {})}
    />
  )
}
