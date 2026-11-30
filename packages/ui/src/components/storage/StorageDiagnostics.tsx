// Хранилище (A3): общие части экранов состояния хранилища.
//
// Список «что проверить» один на все режимы: тот же текст нужен блокирующему
// оверлею (`StorageBlockingOverlay`), и экрану «сервер не отвечает»
// (`auth/UnreachableScreen`) — если процесс упал по коду 69 (БД недоступна на
// старте), REST не отвечает вовсе, и человек видит именно его. Дублировать
// подсказки по местам нельзя: они разъедутся.
import { useI18n } from '@/lib/i18n'
import { formatDateTime } from '@/lib/formatDate'

/** Подсказки диагностики хранилища: команды и куда смотреть. */
export function StorageDiagnosticsList({ withRecoveryHint = false }: { withRecoveryHint?: boolean }) {
  const { t } = useI18n()
  return (
    <div data-testid="storage-diagnostics">
      <div className="mb-1 text-xs font-medium text-foreground">{t('storage.diagnostics.intro')}</div>
      <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
        <li>{t('storage.diagnostics.doctor')}</li>
        <li>{t('storage.diagnostics.logs')}</li>
        <li>{t('storage.diagnostics.containers')}</li>
        <li>{t('storage.diagnostics.database')}</li>
        {withRecoveryHint && <li>{t('storage.diagnostics.recovery')}</li>}
      </ul>
    </div>
  )
}

/**
 * Строка «поле: значение» для карточки состояния.
 *
 * `iso` — метка времени сервера: показываем абсолютное время в локали UI
 * (`formatDateTime`), а не «5 минут назад» — в диагностике важно, **во сколько**
 * всё сломалось, а относительное время врёт после перезагрузки страницы.
 */
export function StorageField({
  label,
  value,
  iso,
  testId,
}: {
  label: string
  value?: string | null
  iso?: string | null
  testId?: string
}) {
  const { locale } = useI18n()
  const text = iso ? formatDateTime(iso, locale) : value
  if (!text) return null
  return (
    <div className="flex gap-2 text-xs" data-testid={testId}>
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-foreground">{text}</dd>
    </div>
  )
}
