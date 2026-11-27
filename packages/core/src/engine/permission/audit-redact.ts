/**
 * F-P5 (REPORT.md): маскирование значений, похожих на креды, перед записью
 * команды в журнал **решений по правам** (`scope:'permission'`).
 *
 * Журнал хранит для `execute_shell` саму команду (наследие записи `grant`), а
 * команды регулярно несут секреты в аргументах: `curl -H "Authorization:
 * Bearer …"`, `TOKEN=… cmd`, `psql "postgres://user:pass@host/db"`,
 * `--password=…`, `-u user:pass`, `key=…`/`api_key: …`. С появлением режима `audit.permission.mode
 * = 'all'` (журналируются и автоматические решения по правилам) объём записей
 * и поверхность утечки выросли, а маскирования не было.
 *
 * Инвариант модуля: **структура команды сохраняется, значения кредов — нет**
 * (маска — литерал {@link AUDIT_REDACTED}). Функция чистая, без зависимостей и
 * **идемпотентная**: повторная обработка уже замаскированной строки её не
 * меняет (журнал переиспользуется при чтении/пересылке, «двойная» маска
 * недопустима).
 *
 * Это гигиена журнала, а не граница безопасности: permission-решения
 * вычисляются по **исходной** команде, маскируется только запись аудита.
 */

/** Маска значения, похожего на креды. */
export const AUDIT_REDACTED = '<redacted>';

/**
 * Имена переменных окружения, значения которых считаем кредами.
 *
 * Совпадение по подстроке (а не по точному имени): `GITHUB_TOKEN`,
 * `OPENAI_API_KEY`, `DB_PASSWORD`, `AWS_SECRET_ACCESS_KEY`, `PGPASSWORD` —
 * список открытый, поэтому консервативно маскируем всё «секретное» по имени.
 */
const SECRET_ENV_NAME =
  /(TOKEN|SECRET|PASSWORD|PASSWD|APIKEY|API_KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL)/i;

/**
 * Схема URL с встроенными кредами (схема://логин:секрет@хост): логин сохраняется
 * (он не секрет), секрет заменяется маской.
 *
 * Пользователь может быть пустым (`redis://:pass@host`), пароль — любой без
 * `@`/`/`/пробела.
 */
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/[^\s:@/]*):([^\s@/]+)@/gi;

/**
 * `Authorization: Bearer|Basic|Token <cred>` → значение маскируется.
 *
 * Схема авторизации и имя заголовка остаются: журнал отвечает на вопрос «что
 * было предъявлено», не раскрывая сам кред.
 */
const AUTH_HEADER = /(\bauthorization\s*:\s*(?:bearer|basic|token)\s+)([^\s"']+)/gi;

/**
 * `Bearer <cred>` / `Basic <cred>` вне заголовка (в т.ч. значение `-H`).
 *
 * Ограничения `{8,}` и алфавит токена — чтобы не маскировать обычный текст
 * (`Bearer`/`Basic` как слово в аргументе). Уже замаскированное значение не
 * матчится (в `<redacted>` есть `<`/`>`) — идемпотентность.
 */
const AUTH_SCHEME_CRED = /(\b(?:bearer|basic)\s+)([A-Za-z0-9._~+/=-]{8,})/gi;

/**
 * Заголовки-креды вида `X-Api-Key: …`, `X-Auth-Token: …`, `Cookie: …` (в т.ч.
 * значение `-H`/`--header`): маскируется значение заголовка целиком.
 */
const HEADER_CREDENTIALS =
  /(\b(?:x-api-key|x-auth-token|x-access-token|x-csrf-token|api-key|apikey|token|cookie|set-cookie|proxy-authorization)\s*:\s*)([^\s"']+)/gi;

/**
 * Присваивание переменной окружения (`KEY=value`, в т.ч. `KEY="value"`).
 *
 * Границей считается начало строки, пробел и разделители команд, а также `?`
 * (параметр query-строки с токеном). Перед именем **не** допускается `-`:
 * флаги (`--password=…`) обрабатывает {@link SECRET_FLAGS}.
 */
const ENV_ASSIGNMENT =
  /(^|[\s;&|()?])([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|)"']*)/g;

/**
 * Присваивание/пара «имя-секрет: значение» в любой форме: `key=…`, `key: …`,
 * `api_key: …`, `apiKey=…`, `access_key=…`, `token=…`, `password: …`.
 *
 * Прежние проходы ловили только `ENV_ASSIGNMENT` (имена с
 * TOKEN/SECRET/PASSWORD/API_KEY) и заголовки `X-Api-Key: …` — поэтому короткие
 * имена (`key=<value>`, `api_key: <value>`) оставались открытыми, а значение в
 * отказе выглядело замаскированным только потому, что совпадало с известным
 * `apiKey` (другое значение утекало). Имена перечислены явно; `\b` не даёт
 * зацепить `monkey=`/`keystore=`, а значение — в кавычках или до разделителя
 * команды.
 */
const SECRET_ASSIGNMENT =
  /(\b(?:key|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|token|password|passwd|secret)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s;&|"']+)/gi;

/**
 * `secret <значение>` без разделителя — форма из текстов ошибок провайдеров
 * («invalid secret …», «bad secret …»). Алфавит/длина значения ограничены
 * (`{8,}`), чтобы не маскировать обычные слова («secret value»); уже
 * замаскированное значение не матчится (в `<redacted>` есть `<`).
 */
const SECRET_WORD = /(\bsecret\s+)([A-Za-z0-9._~+/=-]{8,})/gi;

/**
 * Флаги, значение которых — секрет: `--token …`, `--token=…`, `--password …`,
 * `--api-key=…`, `--secret …`, `--key=…` и т.п.
 */
const SECRET_FLAGS =
  /((?:^|\s)--(?:token|password|passwd|api-key|apikey|secret|key|client-secret|access-key|private-key)(?:=|\s+))("[^"]*"|'[^']*'|[^\s;&|]+)/gi;

/**
 * Короткий `-p<pass>` (mysql/psql: пароль приклеен к флагу).
 *
 * Порт (`-p8080:80`, `-p5432`) не маскируется — там нет секрета, а потеря
 * номера порта в журнале вредна (по ней разбирают инцидент).
 */
const SHORT_PASSWORD_FLAG = /(^|\s)(-p)([^\s=]+)/g;
const PORT_LIKE = /^[\d:]+$/;

/**
 * `-u user:pass` / `--user user:pass` / `--username=user:pass` → пароль
 * маскируется, логин сохраняется.
 *
 * `(?!\/)` — отсечка URL в значении (`-u redis://:pw@host`): там креды
 * маскирует {@link URL_CREDENTIALS}, а «пароль» вида `//:pw@host` — не пароль.
 */
const USER_FLAG = /(^|\s)(-u|--user|--username)(=|\s*)([^\s:]+):(?!\/)([^\s]+)/g;

const MASK = AUDIT_REDACTED;

/**
 * Замаскировать значения, похожие на креды, сохранив структуру команды.
 *
 * Порядок проходов важен: URL обрабатывается до флагов (значение флага может
 * быть DSN), схемы авторизации — до заголовков (иначе `Authorization` съел бы
 * `Token`-заголовок целиком).
 */
export function redactAuditCommand(command: string): string {
  if (!command) return command;
  let out = command;

  // DSN со встроенными кредами (схема://логин:секрет@хост) → та же схема,
  // логин сохранён, секрет замаскирован.
  out = out.replace(URL_CREDENTIALS, `$1:${MASK}@`);

  // `Authorization: Bearer <cred>` (схема и имя заголовка остаются).
  out = out.replace(AUTH_HEADER, `$1${MASK}`);
  // `Bearer <cred>` / `Basic <cred>` вне заголовка.
  out = out.replace(AUTH_SCHEME_CRED, `$1${MASK}`);

  // Заголовки-креды: `X-Api-Key: …`, `Token: …`, `Cookie: …`.
  out = out.replace(HEADER_CREDENTIALS, `$1${MASK}`);

  // Переменные окружения: `TOKEN=… cmd` → `TOKEN=<redacted> cmd`.
  out = out.replace(ENV_ASSIGNMENT, (match, prefix: string, name: string) => {
    if (!SECRET_ENV_NAME.test(name)) return match;
    return `${prefix}${name}=${MASK}`;
  });

  // Имя-секрет в любой форме: `key=…`, `api_key: …`, `token=…`, `password: …`.
  // Идёт после `ENV_ASSIGNMENT` (там имя — переменная окружения целиком) и до
  // флагов: `--key k3y` флагом и остаётся.
  out = out.replace(SECRET_ASSIGNMENT, `$1${MASK}`);

  // `secret <значение>` без разделителя (тексты ошибок провайдеров).
  out = out.replace(SECRET_WORD, `$1${MASK}`);

  // Флаги со значением: `--password=…`, `--token …`.
  out = out.replace(SECRET_FLAGS, `$1${MASK}`);

  // Приклеенный короткий пароль: `-pS3cret` (порт не трогаем).
  out = out.replace(SHORT_PASSWORD_FLAG, (match, prefix: string, flag: string, value: string) => {
    if (PORT_LIKE.test(value)) return match;
    return `${prefix}${flag}${MASK}`;
  });

  // `-u user:pass` → `-u user:<redacted>`.
  out = out.replace(
    USER_FLAG,
    (match, prefix: string, flag: string, sep: string, user: string) => {
      // Логин не секрет; маскируется только пароль.
      if (user === MASK) return match;
      return `${prefix}${flag}${sep}${user}:${MASK}`;
    },
  );

  return out;
}
