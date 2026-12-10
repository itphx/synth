// Секция ACL «Доступ» — общий компонент форм модели и балансира.
//
// Вынесена из `ModelsPanel` (ADR-072/ADR-156): правила ACL у модели и у
// модель-группы — **одна и та же семантика** (`ModelAccess`: пусто — доступно
// всем, запрет по роли сильнее разрешений), поэтому форма балансира обязана
// показывать ровно тот же набор полей, а не свою копию. Копия разошлась бы с
// моделью молча — а цена расхождения «в админке два разных ACL».

import { useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

import type { ModelAccessDraft } from '@/lib/api/synthApi'
import { MODEL_ACCESS_ROLES } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { MultiSelectField, TextField } from '../ui/settings'

/** Вариант мульти-выбора (пользователь/группа) для секции «Доступ». */
export interface AccessOption {
  value: string
  label: string
}

export interface ModelAccessFieldsProps {
  draft: ModelAccessDraft
  onChange: (next: ModelAccessDraft) => void
  /** Префикс `data-testid`: `<prefix>-allow-role-USER`, `<prefix>-user-input`. */
  testIdPrefix: string
  /** Каталог пользователей + уже выбранные id вне загруженной страницы. */
  userOptions: AccessOption[]
  /** Каталог групп + уже выбранные имена вне загруженной страницы. */
  groupOptions: AccessOption[]
  /** Каталог недоступен/пуст — id добавляется вводом с Enter. */
  usersFallback: boolean
  groupsFallback: boolean
  usersLoadFailed: boolean
  groupsLoadFailed: boolean
}

/**
 * Секция ACL модели (кому она доступна) — одна на форму модели и на диалог
 * массового редактирования, чтобы правила читались одинаково.
 *
 * «Пусто» = ограничения по этой оси нет. Роли — чипы из фиксированного набора
 * (`MODEL_ACCESS_ROLES`, кит `MultiSelectField`); пользователи и группы —
 * чипы из каталога инстанса, а когда каталога нет (standalone, ошибка, пустая
 * страница) — поле ввода id с добавлением по Enter: выбирать иначе нечего.
 */
export function ModelAccessFields({
  draft,
  onChange,
  testIdPrefix,
  userOptions,
  groupOptions,
  usersFallback,
  groupsFallback,
  usersLoadFailed,
  groupsLoadFailed,
}: ModelAccessFieldsProps) {
  const { t } = useI18n()
  const [userInput, setUserInput] = useState('')
  const [groupInput, setGroupInput] = useState('')

  const roleOptions = MODEL_ACCESS_ROLES.map((role) => ({
    value: role as string,
    label: t(`admin.models.access.role.${role}`),
  }))

  const addEntry = (field: 'allowUsers' | 'allowGroups', raw: string) => {
    const value = raw.trim()
    if (value === '' || draft[field].includes(value)) return
    onChange({ ...draft, [field]: [...draft[field], value] })
  }

  /** Enter в поле id — добавление в список (форма не отправляется). */
  const handleEnter = (
    field: 'allowUsers' | 'allowGroups',
    raw: string,
    clear: (value: string) => void,
  ) => (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    addEntry(field, raw)
    clear('')
  }

  return (
    <div className="flex flex-col gap-3 min-w-0" data-testid={testIdPrefix}>
      {/* Семантика ACL словами — иначе «пусто» читается как «никому». */}
      <p className="text-xs text-muted-foreground min-w-0 break-words">
        {t('admin.models.access.hint')}
      </p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <MultiSelectField
          label={t('admin.models.access.allowRoles')}
          values={draft.allowRoles}
          options={roleOptions}
          onChange={(next) => onChange({ ...draft, allowRoles: next })}
          testIdPrefix={`${testIdPrefix}-allow-role`}
          emptyText={t('admin.models.access.anyRole')}
        />
        <MultiSelectField
          label={t('admin.models.access.denyRoles')}
          values={draft.denyRoles}
          options={roleOptions}
          onChange={(next) => onChange({ ...draft, denyRoles: next })}
          testIdPrefix={`${testIdPrefix}-deny-role`}
          emptyText={t('admin.models.access.nothingDenied')}
        />
      </div>

      <MultiSelectField
        label={t('admin.models.access.users')}
        tooltip={t('settings.help.models.accessUsers')}
        values={draft.allowUsers}
        options={userOptions}
        onChange={(next) => onChange({ ...draft, allowUsers: next })}
        testIdPrefix={`${testIdPrefix}-user`}
        emptyText={t('admin.models.access.usersEmpty')}
      />
      {usersLoadFailed && (
        <p
          className="text-[0.625rem] text-muted-foreground"
          data-testid={`${testIdPrefix}-users-error`}
        >
          {t('admin.models.access.usersLoadError')}
        </p>
      )}
      {usersFallback && (
        <TextField
          label={t('admin.models.access.addUser')}
          tooltip={t('settings.help.models.accessUsers')}
          value={userInput}
          onChange={(e) => setUserInput(e.target.value)}
          onKeyDown={handleEnter('allowUsers', userInput, setUserInput)}
          placeholder={t('admin.models.access.userIdPlaceholder')}
          mono
          data-testid={`${testIdPrefix}-user-input`}
        />
      )}

      <MultiSelectField
        label={t('admin.models.access.groups')}
        tooltip={t('settings.help.models.accessGroups')}
        values={draft.allowGroups}
        options={groupOptions}
        onChange={(next) => onChange({ ...draft, allowGroups: next })}
        testIdPrefix={`${testIdPrefix}-group`}
        emptyText={t('admin.models.access.groupsEmpty')}
      />
      {groupsLoadFailed && (
        <p
          className="text-[0.625rem] text-muted-foreground"
          data-testid={`${testIdPrefix}-groups-error`}
        >
          {t('admin.models.access.groupsLoadError')}
        </p>
      )}
      {groupsFallback && (
        <TextField
          label={t('admin.models.access.addGroup')}
          tooltip={t('settings.help.models.accessGroups')}
          value={groupInput}
          onChange={(e) => setGroupInput(e.target.value)}
          onKeyDown={handleEnter('allowGroups', groupInput, setGroupInput)}
          placeholder={t('admin.models.access.groupIdPlaceholder')}
          mono
          data-testid={`${testIdPrefix}-group-input`}
        />
      )}
    </div>
  )
}

/**
 * Опции мульти-выбора из каталога: выбранные значения, которых нет на
 * загруженной странице, **добавляются** своими id — иначе чип не отрисовался
 * бы, а `MultiSelectField` при переключении выбросил бы значение из набора.
 */
export function accessOptions(
  catalog: Array<{ value: string; label: string }>,
  selected: string[],
): AccessOption[] {
  const options = [...catalog]
  const known = new Set(options.map((option) => option.value))
  for (const value of selected) {
    if (known.has(value)) continue
    known.add(value)
    options.push({ value, label: value })
  }
  return options
}
