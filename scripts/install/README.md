# Установщики Synth (one-liner)

Быстрая установка Synth «с нуля» на конечную машину: скрипт сам ставит Node.js,
пакет `@itphx/synth`, запускает инстанс и настраивает автозапуск.

## Linux / macOS — `install.sh`

Раздача по one-liner (скрипт можно исполнить, не сохраняя на диск):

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
   иначе ставит `~/.npm-global` и прописывает его в PATH shell-профиля.
3. **Пакет `@itphx/synth`** — stable из npm-реестра или beta из реестра Gitea.
4. **Запуск + автозапуск** — Linux: `synth service install` (systemd `--user`, ADR-134),
   fallback `nohup synth serve`; macOS: LaunchAgent `ru.itphx.synth` + `launchctl`.
5. Печатает URL, путь к API-ключу и полезные команды.

Идемпотентен: повторный запуск = переустановка (обновление) пакета.

### Опции

| Опция | Описание |
|-------|----------|
| `--help`, `-h` | справка |
| `--beta` | beta-версия (dist-tag `beta` из реестра Gitea) |
| `--port <port>` | порт инстанса (по умолчанию `4300`) |
| `--no-autostart` | не включать автозапуск при входе/загрузке |
| `--no-start` | не запускать инстанс после установки |

### Переменные окружения

| Переменная | Описание |
|------------|----------|
| `SYNTH_INSTALL_CHANNEL` | канал установки (`stable`\|`beta`); `--beta` эквивалентен `beta` |
| `SYNTH_INSTALL_URL` | URL раздачи скрипта (используется при re-exec в bash для `curl \| sh`) |

### Примеры

```bash
curl -fsSL https://synth.itphx.ru/install.sh | sh
curl -fsSL https://synth.itphx.ru/install.sh | sh -s -- --beta --port 4400
sh install.sh --no-autostart
sh install.sh --port 4400 --no-start
```

### Замечания

- Скрипт запускается через `curl | sh` (dash на Debian) и делает re-exec в bash.
  При запуске из pipe dash буферизует stdin вперёд, поэтому скрипт перечитывает
  себя по URL раздачи (`SYNTH_INSTALL_URL`) и исполняет в bash.
- Установщик исполняется дочерним процессом, поэтому в **текущем** шелле команда
  `synth` может быть ещё не видна: перезапустите шелл (PATH прописывается в
  shell-профиль автоматически).
- API-ключ: `<dataDir>/secrets/api-key` (путь печатается в конце установки).

## Windows — `install.ps1`

Раздача по one-liner (PowerShell):

```powershell
irm https://synth.itphx.ru/install.ps1 | iex
```

Или из файла (с параметрами):

```powershell
.\install.ps1 [-Beta] [-Port <порт>] [-NoAutostart] [-NoStart] [-Help]
```

### Что делает

1. **Node.js ≥ 22** — если не найден: ставит LTS через winget (`OpenJSNodeJS.LTS`).
2. **Пакет `@itphx/synth`** — stable из npm-реестра или beta из реестра Gitea
   (через scoped-ключ `--@itphx:registry`, не `--registry`).
3. **Запуск + автозапуск** — Scheduled Task «Synth» («At log on»).
4. Печатает URL и путь к API-ключу.

Идемпотентен: повторный запуск = переустановка (обновление) пакета.

### Параметры

| Параметр | Описание |
|----------|----------|
| `-Help` | справка |
| `-Beta` | beta-версия (dist-tag `beta` из реестра Gitea) |
| `-Port <int>` | порт инстанса (по умолчанию `4300`) |
| `-NoAutostart` | не создавать задачу автозапуска (и удалить существующую) |
| `-NoStart` | не запускать инстанс после установки |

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
- API-ключ: `<dataDir>\secrets\api-key` (путь печатается в конце установки).