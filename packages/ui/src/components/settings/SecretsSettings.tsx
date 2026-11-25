import { Suspense, lazy, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { useAuthStore } from '@/stores/authStore'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { SettingsPanel, SettingsSection } from '@/components/ui/settings'
// PROP-145: модалка грузится лениво — код vault не попадает в чанк настроек.
const SecretsModal = lazy(() =>
  import('@/components/vault/SecretsModal').then((m) => ({ default: m.SecretsModal })),
)

/**
 * PROP-145: раздел настроек «Секреты» — вход в модальное окно `SecretsModal`.
 *
 * Раздел видят сквозные роли vault: `ADMIN`, `LEAD`, `AUDITOR` (гейт роли —
 * каталог настроек, `lib/settings-catalog.ts`). Права внутри окна разные:
 * instance-мутации — только `ADMIN`, вкладка «Управление» — `ADMIN`/`AUDITOR`,
 * проектные мутации — право редактирования проекта (инвариант 21).
 */
export function SecretsSettings() {
  const { t } = useI18n()
  const roles = useAuthStore((s) => s.user?.roles ?? [])
  const isAdmin = roles.includes('ADMIN')
  const [open, setOpen] = useState(false)

  return (
    <SettingsPanel
      title={t('secrets.title')}
      description={t('secrets.settings.description')}
      actions={
        <Button onClick={() => setOpen(true)} data-testid="secrets-settings-open">
          <Icon name="shield-keyhole" className="size-3.5" />
          {t('secrets.open')}
        </Button>
      }
    >
      <SettingsSection
        id="secrets-settings"
        title={t('secrets.settings.sectionTitle')}
        description={t('secrets.settings.sectionDescription')}
      >
        <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground min-w-0">
          <li className="break-words">{t('secrets.settings.writeOnly')}</li>
          <li className="break-words">
            {isAdmin ? t('secrets.settings.adminScope') : t('secrets.settings.readScope')}
          </li>
          <li className="break-words">{t('secrets.settings.projectScope')}</li>
          <li className="break-words">{t('secrets.settings.rotate')}</li>
        </ul>
      </SettingsSection>

      {open && (
        <Suspense fallback={null}>
          <SecretsModal open={open} onOpenChange={setOpen} />
        </Suspense>
      )}
    </SettingsPanel>
  )
}
