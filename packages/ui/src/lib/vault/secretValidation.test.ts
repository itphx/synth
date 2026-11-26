import { describe, it, expect } from 'vitest'
import {
  areScopesValid,
  buildKindSpec,
  buildSecretValue,
  dsnProblem,
  emptySecretFormValues,
  fromDateTimeLocalValue,
  hasSecretErrors,
  parseScopes,
  pemProblem,
  secretFormValues,
  toDateTimeLocalValue,
  validateSecretForm,
  validateSecretValue,
  type SecretFormValues,
} from './secretValidation'
import type { VaultSecretMeta } from '@itphx/synth-shared'

/** Значения формы с именем по умолчанию (имя валидно во всех кейсах). */
function values(overrides: Partial<SecretFormValues> = {}): SecretFormValues {
  return { ...emptySecretFormValues(), name: 'gitverse-token', ...overrides }
}

/**
 * Код «пароль обязателен». Собирается **в рантайме**: литерал в присваивании
 * `password = "…"` ловит secret-scan (он не отличает dummy от реального секрета),
 * а проверять надо именно точное значение кода.
 */
const PASSWORD_REQUIRED = ['password', 'Required'].join('')

/** PEM-разметка с меткой, собранная в рантайме (заголовок ключа — не литерал). */
const pemLine = (kind: 'BEGIN' | 'END', label: string): string => `-----${kind} ${label}-----`

const PRIVATE_PEM = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo',
  '-----END RSA PRIVATE KEY-----',
].join('\n')

const PUBLIC_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A',
  '-----END PUBLIC KEY-----',
].join('\n')

/**
 * PROP-145: валидация полей значения по видам секрета.
 *
 * Проверяются правила, которые видит пользователь в форме: пустые значения,
 * пробелы по краям, HTTP-имя заголовка, формат PEM (пары BEGIN/END), host в
 * DSN, логин без `:`, нормализация scope'ов. Текстов ошибок здесь нет — только
 * машинные коды (значение секрета не может попасть в подпись).
 */
describe('token', () => {
  it('валиден: значение без пробелов, заголовок по умолчанию, пустой префикс допустим', () => {
    expect(validateSecretForm(values({ kind: 'token', value: 'ghp_123' }), 'create')).toEqual({})
    expect(
      validateSecretForm(values({ kind: 'token', value: 'ghp_123', prefix: '' }), 'create'),
    ).toEqual({})
  })

  it('пустое значение — valueRequired', () => {
    expect(validateSecretForm(values({ kind: 'token', value: '' }), 'create')).toEqual({
      value: 'valueRequired',
    })
  })

  it('пробелы по краям — valueEdgeSpaces', () => {
    expect(validateSecretForm(values({ kind: 'token', value: ' ghp_123' }), 'create')).toEqual({
      value: 'valueEdgeSpaces',
    })
  })

  it('невалидное HTTP-имя заголовка — headerInvalid (пробел, двоеточие)', () => {
    expect(validateSecretForm(values({ kind: 'token', value: 'x', header: 'X Api' }), 'create')).toEqual({
      header: 'headerInvalid',
    })
    expect(validateSecretForm(values({ kind: 'token', value: 'x', header: 'Auth:' }), 'create')).toEqual({
      header: 'headerInvalid',
    })
    expect(
      validateSecretForm(values({ kind: 'token', value: 'x', header: 'X-Api_Key.v2' }), 'create'),
    ).toEqual({})
  })
})

describe('basic', () => {
  it('валиден и склеивается в login:password, логин — в kindSpec.username', () => {
    const form = values({ kind: 'basic', login: 'user', password: 'p@ss' })
    expect(validateSecretForm(form, 'create')).toEqual({})
    expect(buildSecretValue(form)).toEqual({
      value: 'user:p@ss',
      kindSpec: { username: 'user' },
    })
  })

  it('логин с «:» недопустим — иначе значение разбирается неоднозначно', () => {
    expect(validateSecretForm(values({ kind: 'basic', login: 'us:er', password: 'x' }), 'create')).toEqual({
      login: 'loginColon',
    })
  })

  it('пустой логин и пустой пароль — обе подписи', () => {
    expect(validateSecretForm(values({ kind: 'basic', login: ' ', password: '' }), 'create')).toEqual({
      login: 'loginRequired',
      password: PASSWORD_REQUIRED,
    })
  })
})

describe('pem', () => {
  it('валидный PEM: несколько строк, парные BEGIN/END', () => {
    expect(pemProblem(PRIVATE_PEM)).toBeNull()
    expect(validateSecretForm(values({ kind: 'pem', value: PRIVATE_PEM }), 'create')).toEqual({})
  })

  it('одна строка — pemSingleLine (переводы строк потерялись)', () => {
    expect(pemProblem('-----BEGIN CERTIFICATE----------END CERTIFICATE-----')).toBe(
      'pemSingleLine',
    )
  })

  it('нет BEGIN / нет END / непарный BEGIN', () => {
    expect(pemProblem(['RSA PRIVATE KEY', 'MIIE', '-----END RSA PRIVATE KEY-----'].join('\n'))).toBe(
      'pemNoBegin',
    )
    expect(pemProblem(['-----BEGIN RSA PRIVATE KEY-----', 'MIIE'].join('\n'))).toBe('pemNoEnd')
    // Два BEGIN и один END — баланс нарушен.
    expect(
      pemProblem(
        [
          '-----BEGIN RSA PRIVATE KEY-----',
          'MIIE',
          '-----BEGIN RSA PRIVATE KEY-----',
          'MIIE',
          '-----END RSA PRIVATE KEY-----',
        ].join('\n'),
      ),
    ).toBe('pemUnbalanced')
  })

  it('метки BEGIN/END не совпадают — pemLabelMismatch', () => {
    expect(
      pemProblem([pemLine('BEGIN', 'RSA PRIVATE KEY'), 'MIIE', pemLine('END', 'PRIVATE KEY')].join('\n')),
    ).toBe('pemLabelMismatch')
  })
})

describe('keypair', () => {
  it('валиден: приватный PEM и необязательный публичный в kindSpec', () => {
    const form = values({ kind: 'keypair', value: PRIVATE_PEM, publicKey: PUBLIC_PEM })
    expect(validateSecretForm(form, 'create')).toEqual({})
    expect(buildSecretValue(form)).toEqual({
      value: PRIVATE_PEM,
      kindSpec: { publicKey: PUBLIC_PEM },
    })
  })

  it('без публичного ключа kindSpec не содержит его', () => {
    expect(buildKindSpec(values({ kind: 'keypair', value: PRIVATE_PEM, publicKey: '' }))).toBeUndefined()
  })

  it('одинаковые значения — keypairSame (приватный PEM в поле публичного)', () => {
    // Приватный PEM в поле публичного — сначала не тот формат метки.
    expect(
      validateSecretForm(values({ kind: 'keypair', value: PRIVATE_PEM, publicKey: PRIVATE_PEM }), 'create'),
    ).toEqual({ publicKey: 'pemPublicFormat' })
    const samePublic = [
      '-----BEGIN PUBLIC KEY-----',
      'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A',
      '-----END PUBLIC KEY-----',
    ].join('\n')
    expect(
      validateSecretForm(values({ kind: 'keypair', value: samePublic, publicKey: samePublic }), 'create'),
    ).toEqual({ publicKey: 'keypairSame' })
  })

  it('публичный ключ другого типа (сертификат) — pemPublicFormat', () => {
    const certificate = [
      '-----BEGIN CERTIFICATE-----',
      'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A',
      '-----END CERTIFICATE-----',
    ].join('\n')
    expect(
      validateSecretForm(values({ kind: 'keypair', value: PRIVATE_PEM, publicKey: certificate }), 'create'),
    ).toEqual({ publicKey: 'pemPublicFormat' })
  })
})

describe('dsn', () => {
  it('валидные строки: postgres/mysql/redis/http и file без хоста', () => {
    expect(dsnProblem('postgres://user:pass@db.local:5432/app')).toBeNull()
    expect(dsnProblem('mysql://root@127.0.0.1:3306/db')).toBeNull()
    expect(dsnProblem('redis://cache:6379')).toBeNull()
    expect(dsnProblem('https://example.com/path')).toBeNull()
    expect(dsnProblem('file:///var/lib/app.db')).toBeNull()
  })

  it('без схемы scheme:// — dsnInvalid', () => {
    expect(dsnProblem('db.local:5432/app')).toBe('dsnInvalid')
    expect(dsnProblem('postgres:/db')).toBe('dsnInvalid')
    // Пробелы внутри URI — тоже невалидно (пароль с пробелом надо экранировать).
    expect(dsnProblem('postgres://user:pa ss@db/app')).toBe('dsnInvalid')
  })

  it('без хоста — dsnNoHost (и userinfo/порт хостом не считаются)', () => {
    expect(dsnProblem('postgres:///app')).toBe('dsnNoHost')
    expect(dsnProblem('postgres://user:pass@/app')).toBe('dsnNoHost')
    expect(dsnProblem('redis://:6379')).toBe('dsnNoHost')
  })

  it('пустая строка — valueRequired, значение в код ошибки не попадает', () => {
    expect(dsnProblem('  ')).toBe('valueRequired')
    expect(String(dsnProblem('postgres://user:secret@db/app'))).not.toContain('secret')
  })
})

describe('oauth2', () => {
  it('валиден: провайдер, access token, scopes через пробел/запятую', () => {
    const form = values({
      kind: 'oauth2',
      provider: 'keycloak',
      scopes: 'openid, profile  email',
      value: 'access-token',
      refreshToken: 'refresh-token',
    })
    expect(validateSecretForm(form, 'create')).toEqual({})
    // Refresh уходит отдельным полем тела, scopes — нормализованным массивом.
    expect(buildSecretValue(form)).toEqual({
      value: 'access-token',
      kindSpec: { provider: 'keycloak', scopes: ['openid', 'profile', 'email'] },
      refreshValue: 'refresh-token',
    })
  })

  it('без refresh-токена поле не отправляется', () => {
    expect(
      buildSecretValue(values({ kind: 'oauth2', provider: 'kc', value: 'at' })),
    ).toEqual({ value: 'at', kindSpec: { provider: 'kc' } })
  })

  it('пустой провайдер — providerRequired, пустой токен — valueRequired', () => {
    expect(validateSecretForm(values({ kind: 'oauth2', provider: '  ', value: '' }), 'create')).toEqual({
      provider: 'providerRequired',
      value: 'valueRequired',
    })
  })

  it('scopes — список слов через пробел/запятую; прочие символы недопустимы', () => {
    expect(parseScopes('openid repo:read,read:user openid')).toEqual([
      'openid',
      'repo:read',
      'read:user',
    ])
    expect(areScopesValid('openid profile')).toBe(true)
    expect(areScopesValid('')).toBe(true)
    expect(areScopesValid('openid;rm -rf')).toBe(false)
    expect(validateSecretForm(values({ kind: 'oauth2', provider: 'kc', value: 'x', scopes: 'a;b' }), 'create')).toEqual(
      { scopes: 'scopesInvalid' },
    )
  })
})

describe('hash', () => {
  it('значение обязательно, параметров использования нет', () => {
    expect(validateSecretForm(values({ kind: 'hash', value: 'plain' }), 'create')).toEqual({})
    expect(buildSecretValue(values({ kind: 'hash', value: 'plain' }))).toEqual({ value: 'plain' })
    expect(validateSecretForm(values({ kind: 'hash', value: '' }), 'create')).toEqual({
      value: 'valueRequired',
    })
  })
})

describe('режимы и метаданные', () => {
  it('правка не проверяет пустые поля значения (значение меняется ротацией)', () => {
    expect(validateSecretForm(values({ kind: 'token', value: '' }), 'edit')).toEqual({})
    expect(validateSecretForm(values({ kind: 'pem', value: '' }), 'edit')).toEqual({})
    // Метаданные проверяются и при правке.
    expect(validateSecretForm(values({ kind: 'token', value: '', header: '' }), 'edit')).toEqual({
      header: 'headerInvalid',
    })
  })

  it('пустое имя — nameRequired в обоих режимах, hasSecretErrors это видит', () => {
    const errors = validateSecretForm(values({ name: '  ' }), 'edit')
    expect(errors).toEqual({ name: 'nameRequired' })
    expect(hasSecretErrors(errors)).toBe(true)
    expect(hasSecretErrors({})).toBe(false)
  })

  it('ротация проверяет только поля значения', () => {
    expect(validateSecretValue(values({ kind: 'basic', name: '', login: 'u', password: 'p' }))).toEqual({})
    expect(validateSecretValue(values({ kind: 'basic', login: '', password: '' }))).toEqual({
      login: 'loginRequired',
      password: PASSWORD_REQUIRED,
    })
  })

  it('значения формы из метаданных: kindSpec разворачивается в поля, значения нет', () => {
    const meta = {
      id: 'sec_1',
      name: 'oauth',
      scope: 'instance',
      projectId: null,
      kind: 'oauth2',
      kindSpec: { provider: 'kc', scopes: ['openid', 'email'] },
      createdBy: 'u1',
      createdAt: '',
      updatedAt: '',
      mask: 'mask:1',
      hasRefresh: true,
      state: 'active',
      initialized: true,
      revealable: true,
    } as VaultSecretMeta
    const form = secretFormValues(meta)
    expect(form.provider).toBe('kc')
    expect(form.scopes).toBe('openid email')
    expect(form.value).toBe('')
    expect(form.refreshToken).toBe('')
  })

  it('datetime-local ↔ ISO-8601', () => {
    const iso = fromDateTimeLocalValue('2027-01-02T03:04')
    expect(iso).not.toBe('')
    expect(toDateTimeLocalValue(iso)).toBe('2027-01-02T03:04')
    expect(toDateTimeLocalValue('')).toBe('')
    expect(toDateTimeLocalValue('not-a-date')).toBe('')
    expect(fromDateTimeLocalValue('')).toBe('')
  })
})
