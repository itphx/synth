<!-- Логотип: знак цветной, фон подставляется темой (светлая/тёмная). -->
<p align="center">
  <picture>
    <source srcset="docs/resources/synth-logo-dark.svg" media="(prefers-color-scheme: dark)">
    <img src="docs/resources/synth-logo-light.svg" alt="Synth" width="96">
  </picture>
</p>

# Synth

**AI-платформа для командной работы.**  
*0.14.11 — стабильное ядро. 0.14 — внедрение в компанию; 1.0 — после эксплуатационного минимума.*

[English](./README.en.md) · [Документация](https://docs.synth.itphx.ru/) · [GitHub-зеркало](https://github.com/itphx/synth)

Synth — self-hosted платформа для работы с AI-агентами в команде. Один сервер-хаб: люди и агенты делят проекты, сессии и историю, а ключи, модели и аудит остаются на сервере. Запускается на ноутбуке, в Docker, в Kubernetes или в гибридном режиме «локальный UI + корпоративный сервер».

## Возможности

- **Единый хаб.** Ключи, модели, история и аудит — на сервере; несколько человек работают в одной сессии. Доступ к проекту — участники и группы (ADR-140).
- **Агенты и инструменты.** Файловые, shell- и git-инструменты, MCP, скиллы, slash-команды, саб-агенты, фоновые процессы, встроенный терминал (PTY, ADR-132).
- **Контекст.** Ветвление сессий, сжатие контекста в двух режимах — суммаризация и компактизация, маршрутизация и decision-модели.
- **Безопасность.** LLM Gateway включён по умолчанию во всех профилях (ADR-147), недоверенный контент инструментов фильтруется (prompt injection, ADR-146); RBAC, OIDC/API-ключи/service-keys, гранулярные права и полномочия.
- **Данные и знания.** Память агентов: факты, индексы проекта и инстанса, семантический поиск. Хранилище — файлы или PostgreSQL.
- **Автоматизация.** Внешние события и привязки, cron-расписания, таймеры и будильники (ADR-141), пайплайны (preview), webhooks.
- **Исполнение.** Профили и пулы исполнения, remote executor в отдельном процессе (ADR-135).
- **Расширения.** Пакеты расширений (агенты, скиллы, MCP, пайплайны) и плагины с моделью доверия.
- **Интерфейс.** Режимы чата «пузырь»/«лента», зум ответов, Markdown с подсветкой, PWA и темы.
- **Эксплуатация.** `/health`, `/ready`, `/metrics`, отчёты, backup/restore/update/migrate, air-gapped поставка.

<details>
<summary>Скриншоты</summary>

<p align="center">
  <img src="docs/resources/screens/app-dark.png" alt="Synth — чат, файлы проекта и статистика" width="100%"/>
</p>

| Светлая (Flexoki) | Dracula | Nord |
|---|---|---|
| ![Светлая тема](docs/resources/screens/app-light.png) | ![Тема Dracula](docs/resources/screens/theme-dracula.png) | ![Тема Nord](docs/resources/screens/theme-nord.png) |

</details>

## Быстрый старт

Для one-liner установки нужен только `curl` или `wget` (остальное скрипт поставит сам). Для npm — Node.js >= 22, для Docker — Docker. Для сборки из исходников — ещё и pnpm.

### Одной командой (рекомендуется)

Скрипт сам поставит Node.js >= 22 (если его нет), установит Synth, запустит инстанс и настроит автозапуск. В конце напечатает URL и API-ключ (в терминале — значение, при перенаправленном выводе — путь к файлу).

Linux / macOS:

```bash
curl -fsSL https://synth.itphx.ru/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://synth.itphx.ru/install.ps1 | iex
```

Опции: `--port`, `--no-autostart`, `--no-start`, `--beta` (бета-канал), `--print-key`, `--no-print-key`, `--help` — подробности в [`scripts/install/README.md`](scripts/install/README.md).

Если one-liner не подходит (свой Node.js/nvm, закрытый контур, установка вручную) — ручные способы ниже: npm, Docker, из исходников.

### npm (вручную)

Если one-liner не подходит, а Node.js >= 22 уже есть:

```bash
npm i -g @itphx/synth
ollama pull qwen3.8:27b

SYNTH_PROVIDER_OLLAMA_URL=http://localhost:11434 \
SYNTH_PROVIDER_OLLAMA_MODEL=qwen3.8:27b \
SYNTH_PROVIDER_OLLAMA_TYPE=ollama \
SYNTH_API_KEY=my-secret-key \
synth serve
```

Откройте [http://localhost:4300](http://localhost:4300) и введите ключ `my-secret-key`. Провайдер `type: ollama` работает через нативный `/api/chat`, поэтому URL указывается без `/v1`; контекстное окно задаётся переменной `SYNTH_PROVIDER_OLLAMA_NUM_CTX`. Подробнее — [LLM-провайдеры](docs/LLM_PROVIDERS.md).

### Docker

```bash
git clone https://gitverse.ru/itphx/synth synth && cd synth
echo "SYNTH_API_KEY=my-secret-key" > .env
docker compose up -d
```

Откройте [http://localhost:4300](http://localhost:4300) и введите тот же ключ.

### Из исходников

```bash
git clone https://gitverse.ru/itphx/synth synth && cd synth
pnpm install
pnpm build
./scripts/dev.sh
```

`dev.sh` поднимает backend и UI с готовыми портами и переменными. Сборка, тесты и структура монорепозитория — подробнее в разделе [«Разработка»](docs/DEVELOPMENT.md).

## CLI-чат

```bash
synth chat "привет" --provider ollama --model qwen3.8:27b   # один запрос
synth chat --provider ollama --model qwen3.8:27b            # интерактивно
synth                                                       # сразу в чат
```

Настройка провайдеров — [LLM-провайдеры](docs/LLM_PROVIDERS.md).

## Гибридный режим

Synth подключается к корпоративному серверу и показывает локальные и удалённые проекты в одном UI. LLM-запросы идут через сервер: ключи, модели и аудит остаются на нём.

```bash
synth serve --connect https://synth.example.com
```

Откройте UI и войдите в корпоративную учётную запись. Руководство — на портале: [Гибридный режим](https://docs.synth.itphx.ru/deploy/hybrid/).

## Документация

Пользовательские руководства — на портале [docs.synth.itphx.ru](https://docs.synth.itphx.ru/) (только на русском; английская документация для разработчиков — в [`README.en.md`](README.en.md) и [`docs/en/`](docs/en/)).

| Документ | О чём |
|----------|-------|
| [Архитектура](docs/ARCHITECTURE.md) | Компоненты и сценарии развёртывания |
| [Конфигурация](docs/CONFIGURATION.md) | Переменные окружения, `config.yaml`, приоритет настроек |
| [Разработка](docs/DEVELOPMENT.md) | Сборка, тесты, `dev.sh`, структура репозитория |
| [API v2](docs/API_V2.md) | HTTP API: эндпоинты, RBAC, ошибки |
| [LLM-провайдеры](docs/LLM_PROVIDERS.md) | Ollama, OpenAI, Anthropic — настройка и модели |
| [Публикация](docs/PUBLISHING.md) | npm-пакеты, Docker, CI и релиз |
| [Диагностика](docs/TROUBLESHOOTING.md) | Известные проблемы и решения |
| [ADR/PROP](docs/arch_decisions/README.md) | Каталог архитектурных решений |

Остальное — в каталоге [docs/](docs/).

## Лицензия

MIT — [LICENSE](LICENSE) (английский текст, имеющий юридическую силу) и [LICENSE.ru.md](LICENSE.ru.md) (русский перевод).
