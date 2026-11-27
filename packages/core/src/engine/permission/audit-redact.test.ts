/**
 * F-P5 (REPORT.md): маскирование кредов в команде перед записью в журнал
 * решений по правам (`scope:'permission'`).
 *
 * Табличный прогон: каждый класс кредов из находки + проверка, что **реальные
 * фрагменты секретов не встречаются** в результате (мало заменить на
 * `<redacted>` — секрет не должен остаться где-то ещё в строке) + идемпотентность
 * (повторная обработка уже замаскированной команды её не меняет).
 */
import { describe, it, expect } from 'vitest';

import { AUDIT_REDACTED, redactAuditCommand } from './audit-redact.js';

/** Один кейс: что на входе, что должно получиться и какие секреты утекать не должны. */
interface Case {
  name: string;
  input: string;
  expected: string;
  /** Фрагменты, которых в результате быть не должно (реальные секреты). */
  secrets: string[];
}

const CASES: Case[] = [
  {
    name: 'заголовок Authorization: Bearer (значение маскируется)',
    input: 'curl -H "Authorization: Bearer abc123" https://api.example.com',
    expected: `curl -H "Authorization: Bearer ${AUDIT_REDACTED}" https://api.example.com`,
    secrets: ['abc123'],
  },
  {
    name: 'заголовок Authorization: Basic',
    input: 'curl -H "Authorization: Basic dXNlcjpwYXNz" https://x',
    expected: `curl -H "Authorization: Basic ${AUDIT_REDACTED}" https://x`,
    secrets: ['dXNlcjpwYXNz'],
  },
  {
    name: 'заголовок Authorization: Token',
    input: 'curl -H "Authorization: Token tok-98765" https://x',
    expected: `curl -H "Authorization: Token ${AUDIT_REDACTED}" https://x`,
    secrets: ['tok-98765'],
  },
  {
    name: 'заголовок X-Api-Key',
    input: "curl -H 'X-Api-Key: k-12345' https://x",
    expected: `curl -H 'X-Api-Key: ${AUDIT_REDACTED}' https://x`,
    secrets: ['k-12345'],
  },
  {
    name: 'длинная форма --header с токеном',
    input: 'curl --header "X-Auth-Token: ghp_abcdefghij" https://x',
    expected: `curl --header "X-Auth-Token: ${AUDIT_REDACTED}" https://x`,
    secrets: ['ghp_abcdefghij'],
  },
  {
    name: 'Bearer вне заголовка',
    input: 'echo Bearer abcdef1234567890',
    expected: `echo Bearer ${AUDIT_REDACTED}`,
    secrets: ['abcdef1234567890'],
  },
  {
    name: 'переменная окружения в префиксе команды',
    input: 'TOKEN=abc123 curl https://api.example.com',
    expected: `TOKEN=${AUDIT_REDACTED} curl https://api.example.com`,
    secrets: ['abc123'],
  },
  {
    name: 'переменные: секретная маскируется, обычная — нет',
    input: 'GITHUB_TOKEN=ghp_xxx OTHER=visible pnpm test',
    expected: `GITHUB_TOKEN=${AUDIT_REDACTED} OTHER=visible pnpm test`,
    secrets: ['ghp_xxx'],
  },
  {
    name: 'export с секретом',
    input: 'export API_KEY=abc; npm run build',
    expected: `export API_KEY=${AUDIT_REDACTED}; npm run build`,
    secrets: ['abc'],
  },
  {
    name: 'пароль в query-строке URL',
    input: 'curl "https://x/hook?token=abc"',
    expected: `curl "https://x/hook?token=${AUDIT_REDACTED}"`,
    secrets: ['abc'],
  },
  {
    name: 'флаг --token со значением через пробел',
    input: 'curl --token abc123 https://x',
    expected: `curl --token ${AUDIT_REDACTED} https://x`,
    secrets: ['abc123'],
  },
  {
    name: 'флаг --token= (форма =)',
    input: 'curl --token=abc123 https://x',
    expected: `curl --token=${AUDIT_REDACTED} https://x`,
    secrets: ['abc123'],
  },
  {
    name: 'флаг --password=',
    input: 'mysql --password=pa55word -h db',
    expected: `mysql --password=${AUDIT_REDACTED} -h db`,
    secrets: ['pa55word'],
  },
  {
    name: 'флаг --password через пробел',
    input: 'mysql --password pa55word -h db',
    expected: `mysql --password ${AUDIT_REDACTED} -h db`,
    secrets: ['pa55word'],
  },
  {
    name: 'флаги --api-key/--secret/--key',
    input: 'tool --api-key=AKIA123 --secret s3cr3t --key k3y',
    expected: `tool --api-key=${AUDIT_REDACTED} --secret ${AUDIT_REDACTED} --key ${AUDIT_REDACTED}`,
    secrets: ['AKIA123', 's3cr3t', 'k3y'],
  },
  {
    name: 'приклеенный короткий пароль -p<pass>',
    input: 'mysql -pS3cret -u root mydb',
    expected: `mysql -p${AUDIT_REDACTED} -u root mydb`,
    secrets: ['S3cret'],
  },
  {
    name: 'порт -p8080:80 не маскируется (не секрет)',
    input: 'docker run -p8080:80 img',
    expected: 'docker run -p8080:80 img',
    secrets: [],
  },
  {
    name: 'DSN PostgreSQL со встроенным паролем',
    input: 'psql "postgres://user:pass@host/db"',
    expected: `psql "postgres://user:${AUDIT_REDACTED}@host/db"`,
    secrets: ['pass'],
  },
  {
    name: 'DSN с закодированным паролем',
    input: 'psql postgres://user:p%40ss@db:5432/x',
    expected: `psql postgres://user:${AUDIT_REDACTED}@db:5432/x`,
    secrets: ['p%40ss'],
  },
  {
    name: 'https-URL со встроенными кредами',
    input: 'git clone https://user:secretpw@git.example.com/repo.git',
    expected: `git clone https://user:${AUDIT_REDACTED}@git.example.com/repo.git`,
    secrets: ['secretpw'],
  },
  {
    name: 'mysql:// DSN',
    input: 'app --dsn mysql://root:pw@db/app',
    expected: `app --dsn mysql://root:${AUDIT_REDACTED}@db/app`,
    secrets: ['pw'],
  },
  {
    name: 'redis:// с пустым логином',
    input: 'redis-cli -u redis://:pw@cache:6379',
    expected: `redis-cli -u redis://:${AUDIT_REDACTED}@cache:6379`,
    secrets: ['pw'],
  },
  {
    name: 'amqp:// DSN',
    input: 'worker --amqp amqp://guest:rabbitpw@rabbit',
    expected: `worker --amqp amqp://guest:${AUDIT_REDACTED}@rabbit`,
    secrets: ['rabbitpw'],
  },
  {
    name: '-u user:pass (пароль маскируется, логин остаётся)',
    input: 'curl -u user:pass https://x',
    expected: `curl -u user:${AUDIT_REDACTED} https://x`,
    secrets: ['pass'],
  },
  {
    name: '--user user:pass',
    input: 'curl --user user:pass https://x',
    expected: `curl --user user:${AUDIT_REDACTED} https://x`,
    secrets: ['pass'],
  },
  {
    name: '--user=user:pass',
    input: 'curl --user=user:pass https://x',
    expected: `curl --user=user:${AUDIT_REDACTED} https://x`,
    secrets: ['pass'],
  },
  {
    name: '-u без пароля (git push -u) не трогается',
    input: 'git push -u origin master',
    expected: 'git push -u origin master',
    secrets: [],
  },
  {
    name: 'обычная команда ls не меняется',
    input: 'ls -la',
    expected: 'ls -la',
    secrets: [],
  },
  {
    name: 'обычная команда git status не меняется',
    input: 'git status',
    expected: 'git status',
    secrets: [],
  },
  {
    name: 'обычная команда pnpm test не меняется',
    input: 'pnpm test',
    expected: 'pnpm test',
    secrets: [],
  },
  // Формы из текстов отказов/ошибок провайдеров: имя-секрет без `--` и без
  // «секретной» переменной окружения (`KEY=…` прежние проходы не ловили, и
  // значение оставалось в журнале, если не совпадало с известным `apiKey`).
  {
    name: 'key=<value> без секретного имени переменной',
    input: 'provider failed: key=sk-live-XYZ123 status=400',
    expected: `provider failed: key=${AUDIT_REDACTED} status=400`,
    secrets: ['sk-live-XYZ123'],
  },
  {
    name: 'api_key: <value> (двоеточие + подчёркивание)',
    input: 'bad credential api_key: sk-live-ABC987',
    expected: `bad credential api_key: ${AUDIT_REDACTED}`,
    secrets: ['sk-live-ABC987'],
  },
  {
    name: 'api-key: <value> и camelCase apiKey=',
    input: 'api-key: k-777 apiKey=ak-888',
    expected: `api-key: ${AUDIT_REDACTED} apiKey=${AUDIT_REDACTED}`,
    secrets: ['k-777', 'ak-888'],
  },
  {
    name: 'token= и password: — тоже секретные имена',
    input: 'curl -X POST token=tok-555 password: pa55-666',
    expected: `curl -X POST token=${AUDIT_REDACTED} password: ${AUDIT_REDACTED}`,
    secrets: ['tok-555', 'pa55-666'],
  },
  {
    name: 'secret <value> без разделителя',
    input: 'invalid secret sk-live-QWE456 provided',
    expected: `invalid secret ${AUDIT_REDACTED} provided`,
    secrets: ['sk-live-QWE456'],
  },
  {
    name: 'value в кавычках после имени-секрета',
    input: 'env key="sk-live-QUOTED"',
    expected: `env key=${AUDIT_REDACTED}`,
    secrets: ['sk-live-QUOTED'],
  },
  {
    name: 'имя со секретной подстрокой не в начале слова не маскируется ложно',
    input: 'monkey=banana keystore=/tmp/x pnpm test',
    expected: 'monkey=banana keystore=/tmp/x pnpm test',
    secrets: [],
  },
];

describe('redactAuditCommand', () => {
  for (const testCase of CASES) {
    it(testCase.name, () => {
      const result = redactAuditCommand(testCase.input);
      expect(result).toBe(testCase.expected);
      // Главное: значения кредов не остаются в строке ни в каком месте.
      for (const secret of testCase.secrets) {
        expect(result).not.toContain(secret);
      }
    });
  }

  it('идемпотентна: повторная обработка не меняет результат', () => {
    for (const testCase of CASES) {
      const once = redactAuditCommand(testCase.input);
      expect(redactAuditCommand(once)).toBe(once);
    }
  });

  it('несколько секретов в одной команде маскируются все', () => {
    const command =
      'TOKEN=abc123 curl -H "Authorization: Bearer def456" -u user:pw psql "postgres://u:p2@db/x"';
    const result = redactAuditCommand(command);
    for (const secret of ['abc123', 'def456', 'pw', 'p2']) {
      expect(result).not.toContain(secret);
    }
    expect(result).toContain(AUDIT_REDACTED);
  });

  it('пустая строка и undefined-подобные входы возвращаются как есть', () => {
    expect(redactAuditCommand('')).toBe('');
  });
});
