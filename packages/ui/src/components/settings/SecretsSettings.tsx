import { useEffect } from 'react'
import { useI18n } from '@/lib/i18n'
import { useAuthStore } from '@/stores/authStore'
import { SECRETS_INSTANCE_KEY, useSecretsStore } from '@/stores/secretsStore'
import { SecretsList } from '@/components/vault/SecretsList'
import { SecretsInventory } from '@/components/vault/SecretsInventory'
import { SecretsManagement } from '@/components/vault/SecretsManagement'
import { SettingsPanel, SettingsSection } from '@/components/ui/settings'

/** Instance-скоуп: список, ссылки и сводка относятся к записям уровня инстанса. */
const INSTANCE_SCOPE = { scope: 'instance', projectId: null } as const

/**
 * PROP-145: раздел настроек «Секреты» — **одна страница, без вкладок и без
 * модального окна** (решение владельца по дизайну UI).
 *
 * Сверху блок «Секреты инстанса» (список + инлайн-форма создания), под ним
 * блок «Инвентарь» (PROP-145 фаза 5e: фильтры по виду/скоупу, сводка, строки
 * «где используется» и предупреждение doctor `secrets-inventory`), ниже блок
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
  const fetchSecrets = useSecretsStore((s) => s.fetchSecrets)
  // `revision` — инвалидация после мутаций: список и сводка перечитываются.
  const revision = useSecretsStore((s) => s.revision)

  useEffect(() => {
    void fetchSecrets(INSTANCE_SCOPE)
  }, [revision, fetchSecrets])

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
        />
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
