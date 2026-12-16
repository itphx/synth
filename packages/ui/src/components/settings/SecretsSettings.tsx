import { useCallback, useEffect } from 'react'
// `flushSync` — чтобы цикл догрузки кита пагинации увидел новую длину списка в
// props (стор обновляется вне React; см. `loadNextInstancePage`).
import { flushSync } from 'react-dom'
import { useI18n } from '@/lib/i18n'
import { useAuthStore } from '@/stores/authStore'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { SECRETS_INSTANCE_KEY, useSecretsStore } from '@/stores/secretsStore'
import { SecretsList } from '@/components/vault/SecretsList'
import { SecretsInventory } from '@/components/vault/SecretsInventory'
import { SecretsManagement } from '@/components/vault/SecretsManagement'
import { PanelListFooter } from '@/components/panels/PanelListFooter'
import { SettingsPanel, SettingsSection } from '@/components/ui/settings'

/** Instance-скоуп: список, ссылки и сводка относятся к записям уровня инстанса. */
const INSTANCE_SCOPE = { scope: 'instance', projectId: null } as const

/**
 * PROP-145: раздел настроек «Секреты» — **одна страница, без вкладок и без
 * модального окна** (решение владельца по дизайну UI).
 *
 * Сверху блок «Секреты инстанса» (список + инлайн-форма создания), под ним
 * блок «Инвентарь» (PROP-145 фаза 5e: фильтры по виду/скоупу, сводка, список
 * записей и предупреждение doctor `secrets-inventory`), ниже блок
 * «Управление» (`SecretsManagement`: счётчики vault, источник мастер-ключа,
 * проверка doctor, plaintext-находки, ротация мастер-ключа с подтверждением).
 *
 * Гейт роли — каталог настроек (`lib/settings-catalog.ts`): раздел видят
 * сквозные роли vault `ADMIN`, `LEAD`, `AUDITOR`. Права внутри разные:
 * instance-мутации и ротация мастер-ключа — только `ADMIN` (инвариант 21
 * к проектным секретам не относится: они живут в панели «Секреты» проекта).
 * Проектные секреты здесь не показываются — их место в правой панели сессии.
 */
export function SecretsSettings() {
  const { t } = useI18n()
  const roles = useAuthStore((s) => s.user?.roles ?? [])
  const isAdmin = roles.includes('ADMIN')

  const items = useSecretsStore((s) => s.items[SECRETS_INSTANCE_KEY] ?? null)
  const loading = useSecretsStore((s) => s.loading[SECRETS_INSTANCE_KEY] ?? false)
  const error = useSecretsStore((s) => s.error[SECRETS_INSTANCE_KEY] ?? null)
  const pageMeta = useSecretsStore((s) => s.pageMeta)
  const fetchSecrets = useSecretsStore((s) => s.fetchSecrets)
  const loadMoreSecrets = useSecretsStore((s) => s.loadMoreSecrets)
  // `revision` — инвалидация после мутаций: список и сводка перечитываются.
  const revision = useSecretsStore((s) => s.revision)

  useEffect(() => {
    void fetchSecrets(INSTANCE_SCOPE)
  }, [revision, fetchSecrets])

  /** Страничные метаданные скоупа инстанса (`nextOffset` — есть ли ещё страницы). */
  const instancePage = pageMeta?.[SECRETS_INSTANCE_KEY]
  const hasMorePages = instancePage !== undefined && instancePage.nextOffset !== null
  /** Длина уже загруженного списка скоупа (а не показанной порции). */
  const loaded = items?.length ?? 0

  /** Догрузка следующей страницы списка инстанса для кита пагинации. */
  const loadNextInstancePage = useCallback(async () => {
    await loadMoreSecrets(INSTANCE_SCOPE)
    // `flushSync` — чтобы `loaded` в props обновился до резолва промиса
    // (цикл догрузки хука читает props, а не состояние изнутри).
    flushSync(() => undefined)
  }, [loadMoreSecrets])

  /**
   * Итог для кита пагинации.
   *
   * Поиск и фильтр вида в настройках локальные (живут внутри `SecretsList`), а
   * сервер отдаёт страницы скоупа: пока страницы не исчерпаны, итог
   * отфильтрованного списка неизвестен — `null` (кит рисует «все» без числа).
   * Когда страницы исчерпаны, загруженное и есть весь скоуп — итог равен его
   * длине (`pageMeta.total` при отсутствии серверной фильтрации равен ей же,
   * поэтому берём фактическую длину, а не счётчик сервера).
   */
  const pagination = usePanelPagination({
    total: hasMorePages ? null : loaded,
    loaded,
    hasMorePages,
    loadPage: loadNextInstancePage,
    // Мутация (`revision`) перечитывает скоуп с первой страницы — порция назад.
    resetKey: revision,
  })

  return (
    <SettingsPanel
      title={t('secrets.title')}
      description={t('secrets.settings.description')}
    >
      <SettingsSection
        id="secrets-instance"
        title={t('secrets.settings.instanceTitle')}
        description={t('secrets.settings.instanceDescription')}
      >
        <SecretsList
          scope={INSTANCE_SCOPE}
          items={items}
          loading={loading}
          error={error}
          canWrite={isAdmin}
          emptyText={t('secrets.settings.instanceEmpty')}
          testIdPrefix="secrets-settings-instance"
          visibleLimit={pagination.shown}
        />
        <PanelListFooter pagination={pagination} testId="secrets-settings-instance" />
      </SettingsSection>

      <SettingsSection
        id="secrets-inventory"
        title={t('secrets.inventory.title')}
        description={t('secrets.inventory.settingsDescription')}
      >
        <SecretsInventory
          instanceItems={items}
          canReadDoctor={isAdmin}
          revision={revision}
          testIdPrefix="secrets-settings-inventory"
          instanceHasMore={hasMorePages}
          onLoadMoreInstance={loadNextInstancePage}
        />
      </SettingsSection>

      <SettingsSection
        id="secrets-manage"
        title={t('secrets.settings.manageTitle')}
        description={t('secrets.settings.manageDescription')}
      >
        <SecretsManagement canRotateMasterKey={isAdmin} testIdPrefix="secrets-settings-manage" />
      </SettingsSection>
    </SettingsPanel>
  )
}
