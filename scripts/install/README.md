# Установщики Synth (one-liner)

Быстрая установка Synth «с нуля» на конечную машину: скрипт сам ставит Node.js,
пакет `@itphx/synth`, запускает инстанс и настраивает автозапуск.

## Linux / macOS — `install.sh`

Раздача по one-liner (скрипт можно исполнить, не сохраняя на диск). Нужен `curl` или `wget`:

```bash
curl -fsSL https://synth.itphx.ru/install.sh | sh
```

Или из файла:

```bash
sh install.sh [OPTIONS]
```

### Что делает

1. **Node.js ≥ 22** — если не найден:
   - Linux: `nvm` (user-level, без sudo); fallback — NodeSource через `sudo` (apt/dnf);
   - macOS: `brew install node@22` (keg-only PATH); fallback — `nvm`.
2. **user-level npm prefix** (ADR-133: self-update только при user-level prefix) —
   иначе ставит `~/.npm-global` и прописывает его в PATH shell-профиля (вместе с
   каталогом node, если он нестандартный — например, keg-only `node@22` из brew).
3. **Пакет `@itphx/synth`** — stable из npm-реестра или beta из реестра Gitea.
4. **Запуск + автозапуск** — Linux: `synth service install` (systemd `--user`, ADR-134),
   fallback `nohup synth serve`; macOS: LaunchAgent `ru.itphx.synth` + `launchctl`.
5. Печатает URL, API-ключ и полезные команды.

Идемпотентен: повторный запуск = переустановка (обновление) пакета. Настройки
существующего юнита/LaunchAgent (`--port`, `--host`, `--home`, `--data-dir`)
сохраняются, если не переопределены флагами или окружением (`SYNTH_HOME`,
`SYNTH_DATA_DIR`).

### Опции

| Опция | Описание |
|-------|----------|
| `--help`, `-h` | справка |
| `--beta` | beta-версия (dist-tag `beta` из реестра Gitea) |
| `--port <port>` | порт инстанса (по умолчанию `4300` или из существующего юнита) |
| `--no-autostart` | не включать автозапуск при входе/загрузке |
| `--no-start` | не запускать инстанс после установки (подразумевает `--no-autostart`) |
| `--print-key` | всегда печатать значение API-ключа |
| `--no-print-key` | никогда не печатать значение API-ключа (только путь к файлу) |
| `--sha256 <hex>` | сверить sha256 установщика перед запуском (64 hex-символа) |

### Проверка целостности установщика

One-liner (`curl … | sh/bash`) исполняет скрипт сразу с ленты, не сохраняя его на
диск. Если нужно убедиться, что исполняется именно опубликованный установщик:

1. Скачать `SHA256SUMS` и скрипт с `synth.itphx.ru` (рядом с `install.sh`
   публикуется `SHA256SUMS` в формате `sha256sum -c` — контрольные суммы
   `install.sh` и `install.ps1`):

   ```bash
   curl -fsSL https://synth.itphx.ru/SHA256SUMS -o SHA256SUMS
   curl -fsSL https://synth.itphx.ru/install.sh -o install.sh
   sha256sum -c SHA256SUMS --ignore-missing
   ```

2. Запустить с проверкой встроенным механизмом (`--sha256 <hex>` или env
   `SYNTH_INSTALL_SHA256`): сверка идёт с sha256 файла установщика ДО любых
   действий (установка Node/synth, сервис, запись в shell-профиль), при
   несовпадении/некорректном значении/отсутствии инструмента
   (`sha256sum`/`shasum`/`openssl`) — отказ:

   ```bash
   sh install.sh --sha256 "$(awk '/install\.sh$/{print $1}' SHA256SUMS)"
   # или:
   SYNTH_INSTALL_SHA256=<64-hex> sh install.sh
   ```

   Проверка работает при запуске из файла (`sh install.sh` / `bash install.sh`)
   и в re-exec из не-bash шелла (там сверяется тот же временный файл). При
   запуске из pipe под `bash` проверить нечего (тело идёт со stdin) — используйте
   скачанный файл с `--sha256`.

### Переменные окружения

| Переменная | Описание |
|------------|----------|
| `SYNTH_INSTALL_CHANNEL` | канал установки (`stable`\|`beta`); `--beta` эквивалентен `beta` |
| `SYNTH_INSTALL_SHA256` | ожидаемый sha256 установщика (как `--sha256 <hex>`) |

### Примеры

```bash
curl -fsSL https://synth.itphx.ru/install.sh | sh
curl -fsSL https://synth.itphx.ru/install.sh | sh -s -- --beta --port 4400
sh install.sh --no-autostart
sh install.sh --port 4400 --no-start
```

### Замечания

- Нужен `curl` или `wget` (для установки Node.js/NodeSource и nvm; сам скрипт
  по сети повторно не скачивается).
- re-exec в bash: тело не передаётся через `bash -c` (было видно в `ps`) и не
  перечитывается по сети (TOCTOU) — оно пишется в приватный временный файл
  (`mktemp`, mode `700`) и исполняется как `bash <tmp> "$@"`; из файла —
  байт-в-байт копия `$0`, из pipe — чтение stdin. При запуске из pipe под bash
  re-exec не нужен (скрипт сразу исполняется bash). Если stdin читает
  не-bash шелл, буферизующий ввод вперёд (dash), тело читается не полностью —
  скрипт отказывается с советом `curl -fsSL … | bash` или сохранить файл и
  запустить `sh install.sh`.
- Внешние установочные скрипты не исполняются из pipe: установщик nvm
  (v0.40.3) скачивается в файл и сверяется по закреплённому sha256, NodeSource
  — в файл и исполняется как `sudo bash <file>` (проверяется форма: непустой
  shell-скрипт с shebang и упоминанием nodesource; закрепить sha256 для
  `setup_NN.x` нельзя — файл меняется upstream, остаточный риск).
- Установщик исполняется дочерним процессом, поэтому в **текущем** шелле команда
  `synth` может быть ещё не видна: перезапустите шелл (PATH прописывается в
  shell-профиль автоматически).
- API-ключ: `<dataDir>/secrets/api-key`. По умолчанию значение печатается только
  при выводе в терминал (stdout — TTY); при перенаправленном выводе печатается
  путь к файлу. Флаги `--print-key` / `--no-print-key` меняют это поведение.

## Windows — `install.ps1`

Раздача по one-liner (PowerShell):

```powershell
irm https://synth.itphx.ru/install.ps1 | iex
```

Или из файла (с параметрами):

```powershell
.\install.ps1 [-Beta] [-Port <порт>] [-NoAutostart] [-NoStart] [-PrintKey] [-NoPrintKey] [-Help]
```

### Что делает

1. **Node.js ≥ 22** — если не найден: ставит LTS через winget (`OpenJS.NodeJS.LTS`).
2. **Пакет `@itphx/synth`** — stable из npm-реестра или beta из реестра Gitea
   (через scoped-ключ `--@itphx:registry`, не `--registry`).
3. **Запуск + автозапуск** — Scheduled Task «Synth» («At log on»).
4. Печатает URL и API-ключ (в терминале — значение, при перенаправленном выводе — путь к файлу).

Идемпотентен: повторный запуск = переустановка (обновление) пакета.

### Параметры

| Параметр | Описание |
|----------|----------|
| `-Help` | справка |
| `-Beta` | beta-версия (dist-tag `beta` из реестра Gitea) |
| `-Port <int>` | порт инстанса (по умолчанию `4300`) |
| `-NoAutostart` | не создавать задачу автозапуска (и удалить существующую) |
| `-NoStart` | не запускать инстанс после установки (подразумевает отсутствие автозапуска) |
| `-PrintKey` | всегда печатать значение API-ключа |
| `-NoPrintKey` | никогда не печатать значение API-ключа (только путь к файлу) |

### Переменные окружения

При запуске через `irm | iex` параметры не передаются — флаги дублируются через env:

| Переменная | Описание |
|------------|----------|
| `SYNTH_INSTALL_CHANNEL` | канал установки (`stable`\|`beta`); `-Beta` эквивалентен `beta` |
| `SYNTH_INSTALL_PORT` | порт инстанса (по умолчанию `4300`) |
| `SYNTH_INSTALL_NO_AUTOSTART` | `1`/`true`/`yes` — не создавать автозапуск |

### Примеры

```powershell
irm https://synth.itphx.ru/install.ps1 | iex
$env:SYNTH_INSTALL_CHANNEL='beta'; irm https://synth.itphx.ru/install.ps1 | iex
.\install.ps1 -Beta -Port 4400
```

### Замечания

- Beta-канал ставится из реестра Gitea через scoped-ключ `--@itphx:registry`
  (НЕ `--registry` — иначе транзитивные зависимости уйдут в Gitea и установка
  упадёт с 404). Реестр читается без токена.
- API-ключ: `<dataDir>\secrets\api-key`. По умолчанию значение печатается только
  при выводе в терминал; при перенаправленном выводе — путь к файлу
  (`-PrintKey` / `-NoPrintKey` меняют это поведение).
- Файл хранится в **UTF-8 без BOM**: с BOM `irm … | iex` падает на разборе
  (`[CmdletBinding()]`/`param`). На Windows PowerShell 5.1 при запуске из файла
  (`.\install.ps1`) кириллица в сообщениях может отображаться некорректно —
  используйте one-liner (`irm … | iex`) или PowerShell 7+.