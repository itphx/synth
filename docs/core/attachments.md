# Вложения (ADR-115) — core-специфика

Мультимодальный ввод: изображение/аудио/видео/файл как часть сообщения. Байты — только
в blob-порте (том), в сообщении — ссылка; спека — [ADR-115](../../docs/arch_decisions/adr-115-multimodal-input.md),
blob-порты и `blob_refs` — ADR-116.

- **Модель контента.** `PartType` дополнен `image`/`audio`/`video`/`file`, данные части —
  `MediaPartData` (`blobPath`, `sha256`, `mime`, `size`, `name?`, `width?`/`height?`/
  `durationMs?`, `transcript?`). Медиа-часть обязана давать в `content` плейсхолдер
  (`[image: name.png]`) — иначе строковые производные (поиск, экспорт, PG-маппинг) теряют
  факт вложения.
- **Вложения из инструментов — служебные.** `_injectToolAttachments` создаёт user-сообщение
  `author: 'Tool'` с `metadata {source: 'tool-attachment', tool, call_id, agent_role}`; в UI это
  служебный блок «Агент · <имя> · вложение», а не пузырь пользователя. Для авто-заголовка,
  статистики автора и границ хода (`disabled-turns`) такое сообщение **не** реплика человека
  (`sessions/user-messages.ts`, `isServiceUserMessage`).
- **Сервис (`engine/attachments/service.ts`).** `AttachmentService` — единственная точка
  записи байтов: MIME по **сигнатуре** (не по заявленному), лимиты `attachments.*`, allowlist
  префиксов, запрет `image/svg+xml` (XSS), content-addressed путь `attachments/<sha2>/<sha256>`
  + sidecar с именем; `resolve`/`read` отдают только объекты из `attachments/`
  (`isAttachmentPath` — логи и артефакты через этот контур не читаются). `stat`/`readStream`
  в blob-порте дают раздачу потоком (`Range`/`ETag`/`HEAD`).
- **Загрузка потоком и chunked (`service.ts`, `uploads.ts`, `server/routes/attachments*.ts`).**
  `AttachmentService.ingestStream` пишет байты в `attachments/.uploads/<uuid>` через
  `BlobStore.writeStream`, считает sha256 инкрементально, копит первые `MIME_HEAD_BYTES` (4 КиБ)
  для `sniffMime`/`looksLikeSvg` и рвёт поток при превышении `maxBytesPerFile`; финал —
  `move` в content-addressed путь и общий `upload`-путь (дедуп, sidecar, миниатюра, метрики).
  `ingestPath` — тот же финал для готового объекта (chunked). `UploadSessionStore` (**stateless,
  multi-replica**: состояние — на томе рядом с temp-объектом, sidecar
  `attachments/.uploads/<uuid>.json` = `{version, sessionId?, name?, mime?, createdAt}`; **смещение —
  по фактическому размеру файла**, TTL `UPLOAD_SESSION_TTL_MS` = 1 ч, ленивая уборка) обслуживает
  протокол `POST …/uploads` → `PUT /:uploadId?offset=N` → `POST …/complete` → `DELETE`; часть
  ограничена `attachments.maxChunkBytes`, итог — `maxBytesPerFile` (`413`), смещение — `400`;
  `size` — целое ≥ 0 (`invalid` → `400`), квоты — `maxBytesPerSession` (с учётом активных загрузок
  сессии), `maxActiveUploadsPerSession`/`maxActiveUploads` (staging — только глобальный).
  В контуре сессии загрузка привязана к сессии (`sessionId` в sidecar) — чужая сессия её не видит
  (`404`). Роуты общие для сессии и staging (`registerUploadSessionRoutes`); raw-body —
  `openAttachmentRawUpload` (имя `?name=`/`x-file-name`, `declaredMime` из `Content-Type`, MIME всё
  равно по сигнатуре). Требуется **общий том `blobs`** для всех реплик control plane.
- **GC (`prune.ts`, `startAttachmentPruner`).** Три класса записи, все — в одном прогоне
  (сразу при старте и далее каждые 6 ч, `unref`, ошибки не роняют): **осиротевшие объекты**
  (нет `blob_refs` И старше `attachments.gcDays`; sidecar удаляется вместе с объектом) —
  живой объект старым быть может, поэтому по возрасту не удаляем; **кэши** `attachments/.thumbs/`
  и `attachments/.derived/` (включая `compress/`) — производные без `blob_refs`, регенерируемые:
  чистятся по `gcDays` (mtime) **без** проверки ссылок, `gcDays <= 0` — не чистятся;
  **временные объекты загрузок** `attachments/.uploads/` — temp незавершённой chunked-загрузки:
  свой TTL `UPLOAD_SESSION_TTL_MS` (1 ч), **независимо от `gcDays`** (иначе при `gcDays = 0`
  копились бы бесконечно: ленивая уборка сессий загрузки срабатывает только при активности
  протокола). Счётчик `synth_attachment_gc_removed_total` — суммарно по всем классам.
- **Миниатюры (`thumbnails.ts`, `?variant=thumb`).** Производный JPEG
  `attachments/.thumbs/<sha256>-<width>.jpg` (legacy без ширины — только при 512), ленивая
  генерация через `MediaRunner` (видео — кадр на 1 с или 10 % длительности), `THUMBNAIL_MAX_WIDTH`
  512/quality 4/кап 4 МиБ; `image`/`video` — кадр, `audio`/`file`/`pdf` — `none`. Метаданные
  `thumb {status,width,height}` — аддитивное поле sidecar (best-effort); при выключенном
  `attachments.thumbnail.enabled` существующие файлы отдаются, новые не создаются.
  **Длительность видео** (`video`): sidecar → вход вызывающего → проба `ffmpeg -i` без выхода
  (`parseFfmpegDurationMs` — `Duration: HH:MM:SS.xx` из stderr; ffmpeg завершается ошибкой — это
  норма). Кладётся в sidecar аддитивно (рядом с `thumb`, существующее значение не перезаписывается)
  → `AttachmentService.resolve` отдаёт её в сжатие (адаптивный битрейт) и в извлечение кадров.
  Ошибка/нет `Duration` → поле не пишется (ход не падает).
- **Сжатие (`compress.ts`, проводка в `hydrate.ts`).** Только на границе отправки (оригинал в blob
  не меняется): `resolveCompressTarget` по MIME и `attachments.compression`, кэш
  `attachments/.derived/compress/<sha256>_<profile>.<ext>`, `MAX_COMPRESSED_BYTES` 32 МиБ;
  форматы — PNG→PNG, прочее→JPEG, video→MP4 H.264/AAC (только при
  `compatibility.supportsNativeVideo`), audio→mp3/wav (`resolveNativeAudioFormat` по списку
  `compatibility.nativeAudioFormats`, `null` — не сжимать);
  **видео — адаптивный битрейт** (`resolveVideoBitrateKbps`): длительность (из sidecar,
  `HydrateOptions.compress` → `meta.durationMs`) → `floor(MAX_NATIVE_VIDEO_BYTES * 8 / 1000 /
  секунды) - audioBitrateKbps`, ограничен настройкой `compression.video.bitrateKbps` сверху и
  `MIN_VIDEO_BITRATE_KBPS` (300) снизу; без длительности — прежнее поведение (битрейт из настроек).
  `MAX_NATIVE_VIDEO_BYTES` = 14 МиБ (≈18.7 МиБ base64 — влезает в `MAX_ATTACHMENT_BASE64_BYTES`
  20 МиБ). Профиль кэша включает **вычисленный** битрейт — смена длительности не подменяет кэш;
  сжатая копия не меньше оригинала/ошибка/`no_ffmpeg` → `null` (отправляется оригинал).
- **Медиа-раннер (`engine/media/runner.ts`).** Единственный путь запуска `ffmpeg` (derive, кадры
  видео, транскод аудио, миниатюры, сжатие): inline — `spawn` в `tmpdir()`, remote — через
  `ExecutionPort.execute` с `requires: ['ffmpeg']` в `{workspacesRoot}/.synth-media/<uuid>`;
  `MediaRunResult` типизирован (`no_ffmpeg`/`dependency_missing`/`timeout`/`aborted`/`max_output`/
  `failed`), исключений не бросает, каталог удаляется в `finally`. Капы:
  `MEDIA_FFMPEG_TIMEOUT_MS` 60 c, stdout 32 МиБ / output 64 МиБ. После **жёсткого kill** `finally`
  не выполняется — оставшиеся каталоги `.synth-media/*` убирает `startMediaTempPruner`
  (`engine/media/pruner.ts`, TTL 1 ч, интервал 6 ч, каталог не создаётся).
- **Гидратация (`hydrate.ts` → `hydrateMediaRefs`) — граница отправки.** Ссылки `mediaRefs` →
  `LLMAttachment[]` только из реплик **user** (медиа в assistant — исходящее, провайдеру не идёт
  и в лимит не попадает);
  порядок исходов: **native** (модальность модели известна и принимается, формат аудио
  поддержан провайдером) → **derive** (назначена aux-модель семейства — в диалог идёт текст) →
  **drop** (`reason: modality|limit|unavailable`). Для **аудио** при заданной
  `attachments.modalityModels.audio` derive идёт **до** native (явный выбор модели обработки
  важнее нативного пути — голосовые контейнеры слишком разнородны). `canDeliverNative` — по полям
  слоя совместимости: `compatibility.nativeAudioFormats` (список `wav`/`mp3`/`ogg`) и
  `compatibility.supportsNativeVideo`: провайдер может не уметь контейнер, хотя
  модальность в каталоге есть — тогда derive/drop вместо молчаливой потери. Дефолт — эвристика по
  типу протокола и RouterAI-совместимому хосту (ADR-117): OpenAI-протокол — wav/mp3 (`+ogg` у
  RouterAI), видео — только у RouterAI-совместимых хостов; Anthropic-протокол — только wav и только
  у RouterAI (официальный Anthropic аудио не принимает, Anthropic-совместимый RouterAI ogg/mp3 не
  слышит; видео — нет). Явные значения перекрывают эвристику (пустой список форматов — «ни одного»),
  поэтому не-routerai прокси с нативным видео (`itphx`, живой тест 2026-11-03) задаёт
  `supportsNativeVideo: true` явно.
  Модальности **неизвестны** — фильтра нет (вложение уходит как есть: тихая потеря запрещена).
  Модель с `video`, но без `audio`: провайдер доставляет по `video` **только кадры** (аудиодорожка
  не доходит — проверено на RouterAI: `minimax/minimax-m3.1-flash` звука не получает), поэтому
  дорожка извлекается `ffmpeg` (`-vn`, wav 16 кГц mono) и уходит aux-модели аудио
  (`attachments.modalityModels.audio`), а её транскрипт дописывается в `content` блоком
  `[video-audio: <name>]` рядом с видео (само видео — нативно). Нет aux/`ffmpeg` — видео нативно
  без транскрипта. Аудио-в-видео (MP4 с чёрным кадром) **не делается**: обход не работал и жёг
  токены на кадры.
  Суммарный base64 ограничен (`MAX_ATTACHMENT_BASE64_BYTES` 20 МиБ, отбрасываются самые старые);
  гидратация трёхфазная: A — метаданные и решения (модальность/derive/compress) без чтения байтов,
  B — base64-бюджет от новых к старым, C — чтение/кодирование только выбранных;
  здесь же `stripMetadata` (JPEG/PNG — EXIF/IPTC/XMP/PNG-текст): в blob лежит **оригинал**,
  очистка — только при отправке провайдеру (и в aux-вызове).
  Отброшенное видно модели блоком `[ATTACHMENTS NOT DELIVERED]`
  (`prompts/system/ATTACHMENTS_DROPPED.{ru,en}.md`, `{model}`/`{modalities}`) — сохранённая
  история не меняется.
- **Доставка — ссылки на маппинге + единственный шов (`media-refs.ts`, `prepare.ts`).** Ссылки на
  вложения кладутся на маппинге (`LLMMessage.mediaRefs`, только реплики `user` —
  `sessionMessagesToLlm` в `orchestrator/prompt-info.ts`, `messageToLLMMessage` в
  `tools/task/prompt.ts`; правила — `media-refs.ts`), байты (`attachments`) появляются **только** в
  `prepareRequestMessages` (`prepare.ts`) перед вызовом провайдера. Любая пересборка контекста
  посреди хода (steering, recovery после overflow, mid-turn compression, дочерняя сессия) получает
  медиа автоматически; индексное сопоставление LLM-сообщений с историей как способ доставки
  запрещено (класс дефекта: инъекция в разрыв приходит после сборки контекста). Шов идемпотентен
  (`mediaRefs` снимаются, blob повторно не читается, блок-пометка не дублируется), бюджет base64
  считается на весь запрос минус уже доставленное. Гейт —
  `engine/attachments/provider-call-census.test.ts` (инвариант 39 корневого `AGENTS.md`).
- **Материализация (`materialize.ts`).** Отброшенное вложение кладётся в
  `<workspace>/attachments/<name>` (имя санитайзится, публикация атомарная без перезаписи,
  дедуп по содержимому, иначе суффикс `-2`, `-3`), модели сообщается путь; нет workspace/прав —
  `null` (ход не падает). Уборка каталога не автоматизирована.
- **Обработка модальностей (`derive.ts`).** `deriveModalityText`: `image`/`pdf` — как есть,
  `audio` — `wav`/`mp3` как есть либо транскод `ffmpeg` в wav 16 кГц mono, `video` — нативно при
  `compatibility.supportsNativeVideo` либо кадры (до 5) через `ffmpeg`; `deriveVideoAudioText` —
  транскрипт аудиодорожки
  видео для модели с `video` без `audio` (`-vn` + aux-модель аудио, отдельное семейство кэша
  `video-audio`); производные объекты и кэш — в `attachments/.derived/`
  (ключ `sha256(blobPath|provider/model|family)`); вызов — только через `GatewayProvider`;
  ошибка/пустой ответ → обычный отброс/прежнее поведение (исключений не бросает). `ffmpeg` —
  внешняя зависимость (`isFfmpegAvailable` через порт исполнения, ADR-078), нет — `no_ffmpeg`.
  Модель сессии не меняется; расход aux-вызова — отдельная запись аналитики по её осям.
- **HTTP.** Загрузка в сессию — `POST /sessions/:id/attachments` (multipart `file`; при
  не-multipart `Content-Type` — raw-body; крупное — chunked `…/attachments/uploads`), раздача —
  `GET /sessions/:id/attachments/:partId` (доступ решает prefix-guard; `?variant=thumb` —
  миниатюра, `404` если её нет); **staging без сессии** — `POST /api/v2/attachments` (те же режимы
  загрузки) и раздача по `GET /api/v2/attachments/:sha256` (шлюзы/пайплайны; объект без ссылок
  живёт `attachments.gcDays`); `attachments: string[]` в `POST /prompt` добавляет медиа-части.
  **Поиск части при раздаче — и в очередях** (`findMediaPart`): приём сообщения историю не пишет,
  оно лежит в `pendingMessages`/`steerInbox` (метаданные) до Phase 1/границы шага, поэтому порядок
  поиска — хвост истории → `pendingMessages` → `steerInbox` → полное чтение (иначе превью свежей
  реплики — `404`). `404` раздачи отдаётся с `Cache-Control: no-store`: отсутствие части не
  кэшируется, иначе браузер не перезапросит превью после материализации.
  Лимиты — `attachments.*` (`maxChunkBytes` — только chunked; `maxActiveUploads*` — число активных
  сессий загрузки), нарушение → `413`/`415` (невалидный `size` — `400`).
- **События и прогоны.** Вложения внешнего события проверяются `EventIngress` (dedupKey
  обязателен); вложения прогона пайплайна — `engine/pipelines/attachments.ts` (вход, маппинг,
  `prev.artifacts`). Подробности — в «Карте модулей».
- **Метрики** — `synth_attachment_*` (загрузки/выдачи/GC; ADR-094: имена и лейблы — контракт).
