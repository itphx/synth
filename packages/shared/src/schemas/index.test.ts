import { describe, it, expect, expectTypeOf } from 'vitest';
import { z } from 'zod';
import {
  gitRepoConfigSchema,
  normalizeGitRepoConfig,
  patchObjectSchema,
  projectCreateSchema,
  projectUpdateSchema,
  sshKeyCreateSchema,
  sshKeyUpdateSchema,
  sessionCreateSchema,
  sessionSettingsSchema,
  sessionUpdateSchema,
  normalizeIconKey,
  normalizeColorKey,
  isProjectIconKey,
  isProjectColorKey,
  synthEventSchema,
  eventIngestSchema,
  eventKeyIngestSchema,
  eventAttachmentRefSchema,
  eventIdentitySchema,
  eventBindingSchema,
  sessionRequestSchema,
  scheduleTargetSchema,
  scheduleInputSchema,
  scheduleSchema,
  scheduleJobSchema,
  eventRouteTargetSchema,
  contextDefaultsSchema,
  stickyNotesLimitsSchema,
  instructionsLimitsSchema,
  projectInstructionsUpdateSchema,
  projectLlmUpdateSchema,
} from './index.js';
import { PROJECT_ICON_KEYS, PROJECT_COLOR_KEYS } from '../types/index.js';
import type { ContextDefaults, StickyNotesLimits, InstructionsLimits } from '../types/index.js';

describe('contextDefaultsSchema (дефолты оптимизации контекста)', () => {
  it('схема и контракт типа ContextDefaults совпадают', () => {
    expectTypeOf(contextDefaultsSchema.parse({})).toEqualTypeOf<ContextDefaults>();
  });
  it('parse({}) даёт дефолты сжатия (compaction)', () => {
    expect(contextDefaultsSchema.parse({})).toEqual({
      contextOptimization: 'compaction',
      summarizationEnabled: true,
      summarizationTriggerMode: 'messages',
      summarizeAfterN: 10,
      summarizeTokenThreshold: 50,
      summarizationHeadMessages: 2,
      summarizationTailMessages: 3,
      summarizationKeepTokens: 5000,
      compactionKeepTokens: 15000,
      compactionTokenThreshold: 85,
      slidingWindowMode: 'messages',
      slidingWindowMessageLimit: 10,
      slidingWindowTokenThreshold: 80,
    });
  });

  it('частичный патч через patchObjectSchema не подставляет дефолты', () => {
    const patch = patchObjectSchema(contextDefaultsSchema);
    expect(patch.parse({})).toEqual({});
    expect(patch.parse({ summarizeAfterN: 5 })).toEqual({ summarizeAfterN: 5 });
  });

  it('границы: сообщения ≥ 1, проценты 1..100', () => {
    expect(contextDefaultsSchema.safeParse({ summarizeAfterN: 0 }).success).toBe(false);
    expect(contextDefaultsSchema.safeParse({ slidingWindowMessageLimit: 0 }).success).toBe(false);
    expect(contextDefaultsSchema.safeParse({ summarizationHeadMessages: 0 }).success).toBe(false);
    expect(contextDefaultsSchema.safeParse({ summarizeTokenThreshold: 0 }).success).toBe(false);
    expect(contextDefaultsSchema.safeParse({ summarizeTokenThreshold: 101 }).success).toBe(false);
    expect(contextDefaultsSchema.safeParse({ slidingWindowTokenThreshold: 101 }).success).toBe(false);
    expect(contextDefaultsSchema.safeParse({ summarizeTokenThreshold: 1 }).success).toBe(true);
    expect(contextDefaultsSchema.safeParse({ summarizeTokenThreshold: 100 }).success).toBe(true);
    // Сжатие: keep-токены ≥ 0, порог компактизации 1..100.
    expect(contextDefaultsSchema.safeParse({ summarizationKeepTokens: -1 }).success).toBe(false);
    expect(contextDefaultsSchema.safeParse({ compactionKeepTokens: -1 }).success).toBe(false);
    expect(contextDefaultsSchema.safeParse({ summarizationKeepTokens: 0 }).success).toBe(true);
    expect(contextDefaultsSchema.safeParse({ compactionTokenThreshold: 0 }).success).toBe(false);
    expect(contextDefaultsSchema.safeParse({ compactionTokenThreshold: 101 }).success).toBe(false);
    expect(contextDefaultsSchema.safeParse({ compactionTokenThreshold: 1 }).success).toBe(true);
    expect(contextDefaultsSchema.safeParse({ compactionTokenThreshold: 100 }).success).toBe(true);
  });

  it('неизвестное значение режима — ошибка', () => {
    expect(contextDefaultsSchema.safeParse({ contextOptimization: 'unknown' }).success).toBe(false);
    expect(contextDefaultsSchema.safeParse({ slidingWindowMode: 'tokens' }).success).toBe(true);
  });
});

describe('stickyNotesLimitsSchema (лимиты заметок инстанса)', () => {
  it('схема и контракт типа StickyNotesLimits совпадают', () => {
    expectTypeOf(stickyNotesLimitsSchema.parse({})).toEqualTypeOf<StickyNotesLimits>();
  });

  it('parse({}) даёт 50 заметок и 2000 символов', () => {
    expect(stickyNotesLimitsSchema.parse({})).toEqual({ maxCount: 50, maxChars: 2000 });
  });

  it('границы: maxCount 1..1000, maxChars 1..100000', () => {
    expect(stickyNotesLimitsSchema.safeParse({ maxCount: 1 }).success).toBe(true);
    expect(stickyNotesLimitsSchema.safeParse({ maxCount: 1000 }).success).toBe(true);
    expect(stickyNotesLimitsSchema.safeParse({ maxCount: 0 }).success).toBe(false);
    expect(stickyNotesLimitsSchema.safeParse({ maxCount: 1001 }).success).toBe(false);
    expect(stickyNotesLimitsSchema.safeParse({ maxChars: 1 }).success).toBe(true);
    expect(stickyNotesLimitsSchema.safeParse({ maxChars: 100000 }).success).toBe(true);
    expect(stickyNotesLimitsSchema.safeParse({ maxChars: 0 }).success).toBe(false);
    expect(stickyNotesLimitsSchema.safeParse({ maxChars: 100001 }).success).toBe(false);
    expect(stickyNotesLimitsSchema.safeParse({ maxCount: 1.5 }).success).toBe(false);
  });

  it('частичный патч через patchObjectSchema не подставляет дефолты', () => {
    const patch = patchObjectSchema(stickyNotesLimitsSchema);
    expect(patch.parse({})).toEqual({});
    expect(patch.parse({ maxChars: 500 })).toEqual({ maxChars: 500 });
  });
});

describe('instructionsLimitsSchema (лимиты проектных инструкций)', () => {
  it('схема и контракт типа InstructionsLimits совпадают', () => {
    expectTypeOf(instructionsLimitsSchema.parse({})).toEqualTypeOf<InstructionsLimits>();
  });

  it('parse({}) даёт 10 000 chain, 3 000 lazy и 524 288 порог предупреждения', () => {
    expect(instructionsLimitsSchema.parse({})).toEqual({
      maxChars: 10_000,
      lazyMaxChars: 3_000,
      totalMaxChars: 524_288,
    });
  });

  it('границы: maxChars 1000..500000, lazyMaxChars 1000..200000, totalMaxChars 1000..1000000', () => {
    expect(instructionsLimitsSchema.safeParse({ maxChars: 1000 }).success).toBe(true);
    expect(instructionsLimitsSchema.safeParse({ maxChars: 500000 }).success).toBe(true);
    expect(instructionsLimitsSchema.safeParse({ maxChars: 999 }).success).toBe(false);
    expect(instructionsLimitsSchema.safeParse({ maxChars: 500001 }).success).toBe(false);
    expect(instructionsLimitsSchema.safeParse({ lazyMaxChars: 1000 }).success).toBe(true);
    expect(instructionsLimitsSchema.safeParse({ lazyMaxChars: 200000 }).success).toBe(true);
    expect(instructionsLimitsSchema.safeParse({ lazyMaxChars: 999 }).success).toBe(false);
    expect(instructionsLimitsSchema.safeParse({ lazyMaxChars: 200001 }).success).toBe(false);
    expect(instructionsLimitsSchema.safeParse({ totalMaxChars: 1000 }).success).toBe(true);
    expect(instructionsLimitsSchema.safeParse({ totalMaxChars: 1000000 }).success).toBe(true);
    expect(instructionsLimitsSchema.safeParse({ totalMaxChars: 999 }).success).toBe(false);
    expect(instructionsLimitsSchema.safeParse({ totalMaxChars: 1000001 }).success).toBe(false);
    expect(instructionsLimitsSchema.safeParse({ maxChars: 1000.5 }).success).toBe(false);
  });

  it('частичный патч через patchObjectSchema не подставляет дефолты', () => {
    const patch = patchObjectSchema(instructionsLimitsSchema);
    expect(patch.parse({})).toEqual({});
    expect(patch.parse({ lazyMaxChars: 5000 })).toEqual({ lazyMaxChars: 5000 });
    expect(patch.parse({ totalMaxChars: 150_000 })).toEqual({ totalMaxChars: 150_000 });
  });

  it('projectInstructionsUpdateSchema: strict, optional + null (сброс поля), без totalMaxChars', () => {
    expect(projectInstructionsUpdateSchema.parse({})).toEqual({});
    expect(projectInstructionsUpdateSchema.parse({ maxChars: 60_000 })).toEqual({ maxChars: 60_000 });
    expect(projectInstructionsUpdateSchema.parse({ lazyMaxChars: null })).toEqual({ lazyMaxChars: null });
    expect(projectInstructionsUpdateSchema.safeParse({ unknown: 1 }).success).toBe(false);
    expect(projectInstructionsUpdateSchema.safeParse({ maxChars: 999 }).success).toBe(false);
    // `totalMaxChars` — только инстансная настройка: проект её не перекрывает.
    expect(projectInstructionsUpdateSchema.safeParse({ totalMaxChars: 150_000 }).success).toBe(false);
  });
});

describe('normalizeGitRepoConfig (ADR-076)', () => {
  it('строка → { path }', () => {
    expect(normalizeGitRepoConfig('repos/app')).toEqual({ path: 'repos/app' });
  });

  it('пустая строка → null', () => {
    expect(normalizeGitRepoConfig('')).toBeNull();
  });

  it('объект с path → нормализованная запись', () => {
    const raw = { path: 'repos/app', name: 'app', type: 'ssh', sshKeyId: 'k1' };
    expect(normalizeGitRepoConfig(raw)).toEqual(raw);
  });

  it('legacy-объект { path, defaultBranch } сохраняется', () => {
    expect(normalizeGitRepoConfig({ path: 'r', defaultBranch: 'main' })).toEqual({
      path: 'r',
      defaultBranch: 'main',
    });
  });

  it('невалидный объект (без path) → null', () => {
    expect(normalizeGitRepoConfig({ name: 'app' })).toBeNull();
  });

  it('невалидный type → null', () => {
    expect(normalizeGitRepoConfig({ path: 'r', type: 'git' })).toBeNull();
  });

  it('не-строка/не-объект → null', () => {
    expect(normalizeGitRepoConfig(42)).toBeNull();
    expect(normalizeGitRepoConfig(null)).toBeNull();
    expect(normalizeGitRepoConfig(['r'])).toBeNull();
  });
});

describe('gitRepoConfigSchema (ADR-076)', () => {
  it('path обязателен', () => {
    expect(gitRepoConfigSchema.safeParse({}).success).toBe(false);
    expect(gitRepoConfigSchema.safeParse({ path: 'r' }).success).toBe(true);
  });

  it('type ограничен https/ssh', () => {
    expect(gitRepoConfigSchema.safeParse({ path: 'r', type: 'https' }).success).toBe(true);
    expect(gitRepoConfigSchema.safeParse({ path: 'r', type: 'ssh' }).success).toBe(true);
    expect(gitRepoConfigSchema.safeParse({ path: 'r', type: 'ftp' }).success).toBe(false);
  });
});

describe('project repos: legacy + новая форма (ADR-076)', () => {
  it('projectCreateSchema принимает string[] и объекты', () => {
    const parsed = projectCreateSchema.safeParse({
      name: 'demo',
      repos: ['repos/old', { path: 'repos/new', url: 'git@host:new.git', type: 'ssh' }],
    });
    expect(parsed.success).toBe(true);
  });

  it('projectUpdateSchema принимает string[] и объекты', () => {
    const parsed = projectUpdateSchema.safeParse({ repos: ['repos/old'] });
    expect(parsed.success).toBe(true);
  });
});

describe('sshKeyCreateSchema (ADR-076)', () => {
  it('валидный минимальный payload', () => {
    const parsed = sshKeyCreateSchema.safeParse({
      name: 'deploy',
      privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.name).toBe('deploy');
      expect(parsed.data.agentIds).toBeUndefined();
    }
  });

  it('валидный payload со всеми полями', () => {
    const parsed = sshKeyCreateSchema.safeParse({
      name: 'deploy',
      type: 'deploy',
      privateKey: 'key',
      passphrase: 'secret',
      agentIds: ['a1', 'a2'],
    });
    expect(parsed.success).toBe(true);
  });

  it('пустое имя → ошибка', () => {
    expect(sshKeyCreateSchema.safeParse({ name: '', privateKey: 'k' }).success).toBe(false);
  });

  it('пустой privateKey → ошибка', () => {
    expect(sshKeyCreateSchema.safeParse({ name: 'x', privateKey: '' }).success).toBe(false);
  });

  it('без privateKey → ошибка', () => {
    expect(sshKeyCreateSchema.safeParse({ name: 'x' }).success).toBe(false);
  });

  it('sshKeyUpdateSchema — частичная схема (пустой объект валиден)', () => {
    expect(sshKeyUpdateSchema.safeParse({}).success).toBe(true);
    expect(sshKeyUpdateSchema.safeParse({ name: 'renamed' }).success).toBe(true);
    // id/createdAt в схему апдейта не входят
    const parsed = sshKeyUpdateSchema.safeParse({ id: 'x', createdAt: 'now' });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect('id' in parsed.data).toBe(false);
      expect('createdAt' in parsed.data).toBe(false);
    }
  });

  it('PROP-124: usages — хотя бы одно назначение (пустой список → ошибка)', () => {
    const empty = sshKeyCreateSchema.safeParse({ name: 'x', privateKey: 'k', usages: [] });
    expect(empty.success).toBe(false);
    if (!empty.success) {
      expect(empty.error.issues[0]?.message).toContain('usages');
    }

    const one = sshKeyCreateSchema.safeParse({ name: 'x', privateKey: 'k', usages: ['git'] });
    expect(one.success).toBe(true);

    const both = sshKeyCreateSchema.safeParse({
      name: 'x',
      privateKey: 'k',
      usages: ['git', 'ssh'],
    });
    expect(both.success).toBe(true);

    // Обновление: пустой список — тоже отказ (ключ без назначения бесполезен).
    expect(sshKeyUpdateSchema.safeParse({ usages: [] }).success).toBe(false);
    expect(sshKeyUpdateSchema.safeParse({ usages: ['ssh'] }).success).toBe(true);
  });
});

describe('patchObjectSchema — патч не заполняет отсутствующие ключи (zod 4)', () => {
  it('пустой патч → пустой объект (дефолты не протекают)', () => {
    expect(patchObjectSchema(sessionSettingsSchema).parse({})).toEqual({});
  });

  it('переданные ключи проходят с валидацией исходной схемы', () => {
    const parsed = patchObjectSchema(sessionSettingsSchema).parse({ temperature: 0.1 });
    expect(parsed).toEqual({ temperature: 0.1 });
    // ограничения исходной схемы сохранены
    expect(patchObjectSchema(sessionSettingsSchema).safeParse({ temperature: 5 }).success).toBe(false);
  });

  it('вложенный prefault не подставляется при отсутствии ключа', () => {
    const schema = z.object({ nested: z.object({ x: z.string().default('q') }).prefault({}) });
    expect(patchObjectSchema(schema).parse({})).toEqual({});
    // переданный ключ по-прежнему валидируется по исходной схеме
    expect(patchObjectSchema(schema).parse({ nested: {} })).toEqual({ nested: { x: 'q' } });
  });

  it('sessionUpdateSchema: PATCH settings не заполняет дефолты', () => {
    const parsed = sessionUpdateSchema.parse({ settings: { provider: 'ollama' } });
    expect(parsed.settings).toEqual({ provider: 'ollama' });
  });

  it('create-схема сессии по-прежнему применяет дефолты', () => {
    const parsed = sessionCreateSchema.parse({ settings: {} });
    // Temperature дефолта не имеет: undefined = дефолт модели.
    expect(parsed.settings?.temperature).toBeUndefined();
    // maxTokens: 0 = авто (резолв по каталогу модели / llm.maxTokens на вызове).
    expect(parsed.settings?.maxTokens).toBe(0);
  });
});

describe('sessionSettingsSchema: профиль исполнения (PROP-135 Ф4a)', () => {
  it('принимает и отдаёт executorProfile', () => {
    const parsed = sessionSettingsSchema.parse({ executorProfile: 'devops' });
    expect(parsed.executorProfile).toBe('devops');
  });

  it('поле опционально: без профиля — undefined (профиль по умолчанию)', () => {
    const parsed = sessionSettingsSchema.parse({});
    expect(parsed.executorProfile).toBeUndefined();
  });

  it('не-строка отвергается (400 на невалидное значение)', () => {
    expect(sessionSettingsSchema.safeParse({ executorProfile: 42 }).success).toBe(false);
  });

  it('PATCH сессии: профиль проходит патч-схему', () => {
    const parsed = sessionUpdateSchema.parse({ settings: { executorProfile: 'devops' } });
    expect(parsed.settings?.executorProfile).toBe('devops');
  });
});

describe('sessionSettingsSchema: permissionRuleMeta (ADR-029)', () => {
  const meta = [{ tool: 'read_file', pattern: '/a', by: 'u1', at: '2026-05-01T00:00:00.000Z' }];

  it('принимает и отдаёт permissionRuleMeta', () => {
    const parsed = sessionSettingsSchema.parse({ permissionRuleMeta: meta });
    expect(parsed.permissionRuleMeta).toEqual(meta);
  });

  it('поле опционально', () => {
    expect(sessionSettingsSchema.parse({}).permissionRuleMeta).toBeUndefined();
  });

  it('PATCH сессии: поле проходит патч-схему', () => {
    const parsed = sessionUpdateSchema.parse({ settings: { permissionRuleMeta: meta } });
    expect(parsed.settings?.permissionRuleMeta).toEqual(meta);
  });

  it('невалидная запись отвергается (нет tool/at)', () => {
    expect(sessionSettingsSchema.safeParse({ permissionRuleMeta: [{ tool: 'x' }] }).success).toBe(false);
  });
});

describe('projectLlmUpdateSchema: новые умолчания новых сессий', () => {
  it('принимает defaultReasoningLevel и defaultMode', () => {
    const parsed = projectLlmUpdateSchema.parse({
      defaultReasoningLevel: 'high',
      defaultMode: 'yolo',
    });
    expect(parsed.defaultReasoningLevel).toBe('high');
    expect(parsed.defaultMode).toBe('yolo');
  });

  it('принимает null (сброс дефолта) и отсутствие полей', () => {
    const reset = projectLlmUpdateSchema.parse({ defaultReasoningLevel: null, defaultMode: null });
    expect(reset.defaultReasoningLevel).toBeNull();
    expect(reset.defaultMode).toBeNull();
    const empty = projectLlmUpdateSchema.parse({});
    expect(empty.defaultReasoningLevel).toBeUndefined();
    expect(empty.defaultMode).toBeUndefined();
  });

  it('неизвестные значения → ошибка схемы', () => {
    expect(projectLlmUpdateSchema.safeParse({ defaultReasoningLevel: 'ultra' }).success).toBe(false);
    expect(projectLlmUpdateSchema.safeParse({ defaultMode: 'turbo' }).success).toBe(false);
    expect(projectUpdateSchema.safeParse({ llm: { defaultReasoningLevel: 'max' } }).success).toBe(false);
    expect(projectUpdateSchema.safeParse({ llm: { defaultMode: 'auto' } }).success).toBe(false);
  });

  it('набор уровней размышлений: все значения ReasoningLevel приняты', () => {
    for (const level of ['default', 'none', 'low', 'medium', 'high'] as const) {
      expect(projectLlmUpdateSchema.safeParse({ defaultReasoningLevel: level }).success).toBe(true);
    }
  });

  it('sessionUpdateSchema: reasoningLevel — валидное значение принимается, неизвестное → ошибка', () => {
    expect(sessionUpdateSchema.parse({ settings: { reasoningLevel: 'medium' } }).settings?.reasoningLevel).toBe('medium');
    expect(sessionUpdateSchema.safeParse({ settings: { reasoningLevel: 'ultra' } }).success).toBe(false);
  });
});

describe('иконки/цвета проектов и сессий', () => {
  it('канонические списки непустые, уникальные и без дублей', () => {
    expect(PROJECT_ICON_KEYS.length).toBeGreaterThanOrEqual(19 + 18);
    expect(PROJECT_COLOR_KEYS.length).toBe(16);
    expect(new Set(PROJECT_ICON_KEYS).size).toBe(PROJECT_ICON_KEYS.length);
    expect(new Set(PROJECT_COLOR_KEYS).size).toBe(PROJECT_COLOR_KEYS.length);
  });

  it('дефолтные иконки (folder/chat/cpu) входят в канонический список', () => {
    expect(PROJECT_ICON_KEYS).toContain('folder');
    expect(PROJECT_ICON_KEYS).toContain('chat');
    expect(PROJECT_ICON_KEYS).toContain('cpu');
  });

  it('isProjectIconKey/isProjectColorKey: только канонические ключи', () => {
    expect(isProjectIconKey('rocket')).toBe(true);
    expect(isProjectIconKey('🚀')).toBe(false);
    expect(isProjectIconKey(42)).toBe(false);
    expect(isProjectColorKey('a1')).toBe(true);
    expect(isProjectColorKey('primary')).toBe(false);
    expect(isProjectColorKey('blue')).toBe(false);
    expect(isProjectColorKey(null)).toBe(false);
  });

  it('normalizeIconKey: канонический ключ → как есть, всё прочее → undefined', () => {
    expect(normalizeIconKey('code')).toBe('code');
    expect(normalizeIconKey('🚀')).toBeUndefined();
    expect(normalizeIconKey('')).toBeUndefined();
    expect(normalizeIconKey(undefined)).toBeUndefined();
    expect(normalizeIconKey(null)).toBeUndefined();
  });

  it('normalizeColorKey: канонический ключ → как есть, всё прочее → undefined', () => {
    expect(normalizeColorKey('a1')).toBe('a1');
    expect(normalizeColorKey('success')).toBeUndefined();
    expect(normalizeColorKey('blue')).toBeUndefined();
    expect(normalizeColorKey('red')).toBeUndefined();
    expect(normalizeColorKey('green')).toBeUndefined();
    expect(normalizeColorKey('--primary')).toBeUndefined();
    expect(normalizeColorKey('--syntax-keyword')).toBeUndefined();
    expect(normalizeColorKey('weird')).toBeUndefined();
    expect(normalizeColorKey('🚀')).toBeUndefined();
  });

  it('projectCreate/UpdateSchema: enum-валидация icon/color, null — сброс', () => {
    expect(projectCreateSchema.safeParse({ name: 'p', icon: 'rocket', color: 'a11' }).success).toBe(true);
    expect(projectCreateSchema.safeParse({ name: 'p', icon: '🚀' }).success).toBe(false);
    expect(projectCreateSchema.safeParse({ name: 'p', color: 'blue' }).success).toBe(false);
    expect(projectCreateSchema.safeParse({ name: 'p', icon: null, color: null }).success).toBe(true);
    expect(projectUpdateSchema.safeParse({ icon: 'heart' }).success).toBe(true);
    expect(projectUpdateSchema.safeParse({ color: 'nope' }).success).toBe(false);
  });

  it('sessionCreate/UpdateSchema: icon/color с той же валидацией', () => {
    expect(sessionCreateSchema.safeParse({ icon: 'server', color: 'a3' }).success).toBe(true);
    expect(sessionCreateSchema.safeParse({ icon: 'x' }).success).toBe(false);
    expect(sessionUpdateSchema.safeParse({ color: 'a1' }).success).toBe(true);
    expect(sessionUpdateSchema.safeParse({ color: 'red' }).success).toBe(false);
    expect(sessionUpdateSchema.safeParse({ icon: null, color: null }).success).toBe(true);
  });

  it('PROP-133: состояние доступа в projectCreate/UpdateSchema', () => {
    const state = {
      members: { u1: 'viewer', u2: 'editor' },
      group_members: { team: 'viewer' },
      everyone_role: null,
    };
    expect(projectCreateSchema.safeParse({ name: 'p', ...state }).success).toBe(true);
    expect(projectUpdateSchema.safeParse(state).success).toBe(true);
    // Неизвестная роль — отказ (fail-closed, без «умного» понижения).
    expect(projectCreateSchema.safeParse({ name: 'p', members: { u1: 'superadmin' } }).success).toBe(false);
    expect(projectUpdateSchema.safeParse({ group_members: { team: 'root' } }).success).toBe(false);
    expect(projectUpdateSchema.safeParse({ everyone_role: 'superadmin' }).success).toBe(false);
    // Пустой ключ гранта — отказ.
    expect(projectUpdateSchema.safeParse({ members: { '': 'viewer' } }).success).toBe(false);
    // `everyone_role: 'editor'` — валидно (явное разрешение редактирования).
    expect(projectUpdateSchema.safeParse({ everyone_role: 'editor' }).success).toBe(true);
    expect(projectCreateSchema.safeParse({ name: 'p', everyone_role: 'viewer' }).success).toBe(true);
    // `everyone_role: 'owner'` — отказ: роль `owner` всем пользователям не
    // выдаётся (эскалация прав); роут режет такое значение `400` — схема
    // и роут отдают один контракт.
    expect(projectCreateSchema.safeParse({ name: 'p', everyone_role: 'owner' }).success).toBe(false);
    expect(projectUpdateSchema.safeParse({ everyone_role: 'owner' }).success).toBe(false);
  });
});

describe('synthEventSchema (ADR-089)', () => {
  it('валидное событие, identity по умолчанию — пустой объект', () => {
    const parsed = synthEventSchema.safeParse({
      id: 'evt_1',
      source: 'telegram',
      type: 'message',
      payload: { text: 'hi' },
      dedupKey: 'dedup-1',
      ts: '2026-10-08T00:00:00Z',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.identity).toEqual({});
      expect(parsed.data.payload).toEqual({ text: 'hi' });
    }
  });

  it('сохраняет переданную identity', () => {
    const parsed = synthEventSchema.safeParse({
      id: 'evt_2',
      source: 'telegram',
      type: 'message',
      payload: null,
      identity: { chatKey: 'chat:telegram:1', roles: ['USER'] },
      dedupKey: 'dedup-2',
      ts: '2026-10-08T00:00:00Z',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.identity.chatKey).toBe('chat:telegram:1');
      expect(parsed.data.identity.roles).toEqual(['USER']);
    }
  });

  it('отказ на отсутствующих/пустых обязательных полях', () => {
    expect(synthEventSchema.safeParse({ id: 'evt_1' }).success).toBe(false);
    expect(
      synthEventSchema.safeParse({ id: '', source: 's', type: 't', dedupKey: 'k', ts: 'x' }).success,
    ).toBe(false);
  });

  it('eventIdentitySchema: поля опциональны', () => {
    expect(eventIdentitySchema.safeParse({}).success).toBe(true);
    expect(eventIdentitySchema.safeParse({ principalId: 'u1', roles: ['ADMIN'] }).success).toBe(true);
  });
});

describe('eventIngestSchema: вложения события (ADR-115 × ADR-089)', () => {
  const sha = 'a'.repeat(64);
  const ref = {
    blobPath: `attachments/aa/${sha}`,
    sha256: sha,
    mime: 'image/png',
    size: 1024,
    name: 'photo.png',
  };
  const base = {
    source: 'telegram',
    type: 'message',
    payload: { text: 'смотри' },
    dedupKey: 'tg:update:42',
  };

  it('валидный набор вложений проходит и сохраняется', () => {
    const parsed = eventIngestSchema.safeParse({ ...base, attachments: [ref] });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.attachments).toEqual([ref]);
  });

  it('вложения без dedupKey — отказ (ключ идемпотентности не должен зависеть от содержимого)', () => {
    const { dedupKey: _dedupKey, ...withoutKey } = base;
    const parsed = eventIngestSchema.safeParse({ ...withoutKey, attachments: [ref] });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.some((issue) => issue.path.join('.') === 'dedupKey')).toBe(true);
    }
  });

  it('пустой массив вложений dedupKey не требует (аддитивная совместимость)', () => {
    const { dedupKey: _dedupKey, ...withoutKey } = base;
    expect(eventIngestSchema.safeParse({ ...withoutKey, attachments: [] }).success).toBe(true);
  });

  it('blobPath вне attachments/ — отказ', () => {
    for (const blobPath of [
      'artifacts/aa/obj',
      '/attachments/aa/obj',
      'attachments/../secrets/master.key',
      'attachments/aa/../../etc/passwd',
      'blobs/attachments/aa/obj',
    ]) {
      expect(eventAttachmentRefSchema.safeParse({ ...ref, blobPath }).success).toBe(false);
      expect(eventIngestSchema.safeParse({ ...base, attachments: [{ ...ref, blobPath }] }).success).toBe(
        false,
      );
    }
  });

  it('sha256 не 64 hex — отказ', () => {
    for (const sha256 of ['abc', 'A'.repeat(64), 'g'.repeat(64), `${'a'.repeat(63)}z`]) {
      expect(eventAttachmentRefSchema.safeParse({ ...ref, sha256 }).success).toBe(false);
    }
  });

  it('mime/size обязательны и положительны', () => {
    expect(eventAttachmentRefSchema.safeParse({ ...ref, mime: '' }).success).toBe(false);
    expect(eventAttachmentRefSchema.safeParse({ ...ref, size: 0 }).success).toBe(false);
    expect(eventAttachmentRefSchema.safeParse({ ...ref, size: -1 }).success).toBe(false);
    expect(eventAttachmentRefSchema.safeParse({ ...ref, size: 1.5 }).success).toBe(false);
  });

  it('жёсткий предел — 10 вложений в событии', () => {
    const ten = Array.from({ length: 10 }, () => ref);
    expect(eventIngestSchema.safeParse({ ...base, attachments: ten }).success).toBe(true);
    expect(eventIngestSchema.safeParse({ ...base, attachments: [...ten, ref] }).success).toBe(false);
  });

  it('eventKeyIngestSchema: source опционален, правило dedupKey действует', () => {
    const { source: _source, ...withoutSource } = base;
    expect(eventKeyIngestSchema.safeParse({ ...withoutSource, attachments: [ref] }).success).toBe(true);
    const { dedupKey: _dedupKey, ...noKey } = base;
    expect(eventKeyIngestSchema.safeParse({ ...noKey, attachments: [ref] }).success).toBe(false);
  });

  it('synthEventSchema принимает attachments (аддитивное поле)', () => {
    const parsed = synthEventSchema.safeParse({
      id: 'evt_1',
      source: 'telegram',
      type: 'message',
      payload: null,
      dedupKey: 'dedup-1',
      ts: '2026-10-08T00:00:00Z',
      attachments: [ref],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.attachments).toEqual([ref]);
  });
});

describe('eventBindingSchema (ADR-089)', () => {
  it('валидные режимы bound/ephemeral/queue', () => {
    for (const mode of ['bound', 'ephemeral', 'queue'] as const) {
      expect(eventBindingSchema.safeParse({ id: 'b1', source: 'telegram', mode }).success).toBe(true);
    }
  });

  it('отказ на некорректном/отсутствующем mode (drop недопустим в Binding)', () => {
    expect(eventBindingSchema.safeParse({ id: 'b1', source: 'telegram', mode: 'drop' }).success).toBe(false);
    expect(eventBindingSchema.safeParse({ id: 'b1', source: 'telegram' }).success).toBe(false);
    expect(eventBindingSchema.safeParse({ mode: 'bound' }).success).toBe(false);
  });

  it('полная привязка чата/треда к сессии', () => {
    const parsed = eventBindingSchema.safeParse({
      id: 'b1',
      source: 'telegram',
      chatKey: 'chat:telegram:1',
      threadKey: 'thread:telegram:1:2',
      sessionId: 's1',
      mode: 'bound',
      agentTemplate: 'assistant',
      project: 'p1',
    });
    expect(parsed.success).toBe(true);
  });
});

describe('sessionRequestSchema (ADR-089)', () => {
  it('валидный минимальный запрос', () => {
    const parsed = sessionRequestSchema.safeParse({ initiator: 'external', intent: 'event' });
    expect(parsed.success).toBe(true);
  });

  it('валидный запрос со всеми полями', () => {
    const parsed = sessionRequestSchema.safeParse({
      initiator: 'user',
      intent: 'explicit',
      projectId: 'p1',
      parentId: 's0',
      agentTemplate: 'assistant',
      mode: 'ephemeral',
      ttl: '2h',
      title: 'From event',
      icon: 'rocket',
      color: 'a1',
      sessionOrigin: 'subagent',
      settings: { temperature: 0.2 },
      sourceEventId: 'evt_1',
      dedupKey: 'dedup-1',
    });
    expect(parsed.success).toBe(true);
  });

  it('отказ на некорректном mode/initiator/intent', () => {
    expect(
      sessionRequestSchema.safeParse({ initiator: 'external', intent: 'event', mode: 'drop' }).success,
    ).toBe(false);
    expect(sessionRequestSchema.safeParse({ initiator: 'nobody', intent: 'event' }).success).toBe(false);
    expect(sessionRequestSchema.safeParse({ initiator: 'external', intent: 'other' }).success).toBe(false);
    expect(
      sessionRequestSchema.safeParse({ initiator: 'external', intent: 'event', sessionOrigin: 'other' }).success,
    ).toBe(false);
  });

  it('отказ на неканоническом icon/color', () => {
    expect(
      sessionRequestSchema.safeParse({ initiator: 'external', intent: 'event', icon: '🚀' }).success,
    ).toBe(false);
    expect(
      sessionRequestSchema.safeParse({ initiator: 'external', intent: 'event', color: 'blue' }).success,
    ).toBe(false);
  });
});

describe('schedule schemas (ADR-051 / ADR-089)', () => {
  it('scheduleTargetSchema: четыре варианта (ADR-051 / ADR-089 / ADR-101)', () => {
    expect(scheduleTargetSchema.safeParse({ mode: 'bound', sessionId: 's1' }).success).toBe(true);
    expect(scheduleTargetSchema.safeParse({ mode: 'queue', sessionId: 's1' }).success).toBe(true);
    expect(scheduleTargetSchema.safeParse({ mode: 'bound' }).success).toBe(false);
    expect(scheduleTargetSchema.safeParse({ mode: 'other' }).success).toBe(false);
  });

  it('scheduleTargetSchema: ephemeral-цель требует проект (PROP-141)', () => {
    expect(
      scheduleTargetSchema.safeParse({ mode: 'ephemeral', project: 'proj_1', ttl: '30m' }).success,
    ).toBe(true);
    // Проект у ephemeral-цели обязателен: инстансных автоматизаций нет.
    expect(scheduleTargetSchema.safeParse({ mode: 'ephemeral', ttl: '30m' }).success).toBe(false);
    expect(scheduleTargetSchema.safeParse({ mode: 'ephemeral' }).success).toBe(false);
    expect(
      scheduleTargetSchema.safeParse({ mode: 'ephemeral', project: '', ttl: '30m' }).success,
    ).toBe(false);
  });

  it('scheduleTargetSchema: pipeline-цель (ADR-101) — проект, пайплайн, версия, payload', () => {
    const parsed = scheduleTargetSchema.safeParse({
      mode: 'pipeline',
      projectId: 'proj_1',
      pipelineId: 'pl_1',
      version: 2,
      payload: { sessionId: 'ses_1' },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.mode === 'pipeline' && parsed.data.pipelineId).toBe('pl_1');
    // Версия и payload опциональны.
    expect(
      scheduleTargetSchema.safeParse({ mode: 'pipeline', projectId: 'proj_1', pipelineId: 'pl_1' })
        .success,
    ).toBe(true);
  });

  it('scheduleTargetSchema: pipeline-цель — негативные случаи', () => {
    // Пустой pipelineId.
    expect(
      scheduleTargetSchema.safeParse({ mode: 'pipeline', projectId: 'proj_1', pipelineId: '' })
        .success,
    ).toBe(false);
    // Нет projectId.
    expect(
      scheduleTargetSchema.safeParse({ mode: 'pipeline', pipelineId: 'pl_1' }).success,
    ).toBe(false);
    // Пустой projectId.
    expect(
      scheduleTargetSchema.safeParse({ mode: 'pipeline', projectId: '', pipelineId: 'pl_1' })
        .success,
    ).toBe(false);
    // Версия — целое ≥ 1.
    expect(
      scheduleTargetSchema.safeParse({
        mode: 'pipeline',
        projectId: 'proj_1',
        pipelineId: 'pl_1',
        version: 0,
      }).success,
    ).toBe(false);
    expect(
      scheduleTargetSchema.safeParse({
        mode: 'pipeline',
        projectId: 'proj_1',
        pipelineId: 'pl_1',
        version: 1.5,
      }).success,
    ).toBe(false);
  });

  it('eventRouteTargetSchema: четыре варианта, включая bind (ADR-089 auto-bind)', () => {
    expect(eventRouteTargetSchema.safeParse({ mode: 'bound', sessionId: 's1' }).success).toBe(true);
    expect(eventRouteTargetSchema.safeParse({ mode: 'queue', sessionId: 's1' }).success).toBe(true);
    expect(eventRouteTargetSchema.safeParse({ mode: 'ephemeral', ttl: '30m' }).success).toBe(true);
    expect(eventRouteTargetSchema.safeParse({ mode: 'bind' }).success).toBe(true);
    expect(
      eventRouteTargetSchema.safeParse({ mode: 'bind', agentTemplate: 'agent-x', project: 'p1' }).success,
    ).toBe(true);
    expect(eventRouteTargetSchema.safeParse({ mode: 'bind', agentTemplate: 42 }).success).toBe(false);
    expect(eventRouteTargetSchema.safeParse({ mode: 'other' }).success).toBe(false);
  });

  it('eventRouteTargetSchema: pipeline допустим в ephemeral/bind и отвергается в bound/queue', () => {
    const pipeline = { id: 'pl_1', step: 'publish' };
    const ephemeral = eventRouteTargetSchema.safeParse({ mode: 'ephemeral', ttl: '30m', pipeline });
    expect(ephemeral.success).toBe(true);
    expect(ephemeral.success && ephemeral.data.mode === 'ephemeral' && ephemeral.data.pipeline).toEqual(pipeline);

    const bind = eventRouteTargetSchema.safeParse({ mode: 'bind', agentTemplate: 'a', pipeline });
    expect(bind.success).toBe(true);
    expect(bind.success && bind.data.mode === 'bind' && bind.data.pipeline).toEqual(pipeline);

    // В `bound`/`queue` сессия фиксирована — ссылка на шаг пайплайна недопустима
    // и **отвергается** (строгий вариант: лишние поля не игнорируются молча).
    expect(eventRouteTargetSchema.safeParse({ mode: 'bound', sessionId: 's1', pipeline }).success).toBe(false);
    expect(eventRouteTargetSchema.safeParse({ mode: 'queue', sessionId: 's1', pipeline }).success).toBe(false);
    expect(eventRouteTargetSchema.safeParse({ mode: 'bound', sessionId: 's1', extra: 1 }).success).toBe(false);
  });

  it('eventRouteTargetSchema: pipeline требует непустые id/step', () => {
    expect(
      eventRouteTargetSchema.safeParse({ mode: 'ephemeral', pipeline: { id: '', step: 'publish' } }).success,
    ).toBe(false);
    expect(
      eventRouteTargetSchema.safeParse({ mode: 'ephemeral', pipeline: { id: 'pl_1', step: '' } }).success,
    ).toBe(false);
    expect(
      eventRouteTargetSchema.safeParse({ mode: 'bind', pipeline: { id: 'pl_1', step: 'publish' } }).success,
    ).toBe(true);
  });

  it('eventRouteTargetSchema: сериализация/парсинг pipeline round-trip', () => {
    const target = { mode: 'ephemeral' as const, ttl: '30m', pipeline: { id: 'pl_1', step: 'publish' } };
    const parsed = eventRouteTargetSchema.parse(target);
    expect(parsed).toEqual(target);
    expect(JSON.parse(JSON.stringify(parsed))).toEqual(target);
  });

  it('scheduleInputSchema: enabled по умолчанию true, ровно один триггер', () => {
    const parsed = scheduleInputSchema.safeParse({
      name: 'job',
      every: '1h',
      target: { mode: 'bound', sessionId: 's1' },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.enabled).toBe(true);

    expect(scheduleInputSchema.safeParse({ name: 'x', target: { mode: 'bound', sessionId: 's1' } }).success).toBe(false);
    expect(
      scheduleInputSchema.safeParse({
        name: 'x',
        cron: '* * * * *',
        every: '1h',
        target: { mode: 'bound', sessionId: 's1' },
      }).success,
    ).toBe(false);
    expect(scheduleInputSchema.safeParse({ name: '', every: '1h', target: { mode: 'bound', sessionId: 's1' } }).success).toBe(false);
  });

  it('scheduleSchema: принимает служебные поля', () => {
    const parsed = scheduleSchema.safeParse({
      id: 'sch_1',
      name: 'job',
      enabled: true,
      // PROP-141: проект расписания обязателен (инстансных автоматизаций нет).
      projectId: 'proj_1',
      every: '1h',
      target: { mode: 'ephemeral', agentTemplate: 'triage', project: 'proj_1' },
      payload: { foo: 'bar' },
      catchUp: 'once',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      lastRunAt: '2026-01-01T01:00:00.000Z',
      nextRunAt: '2026-01-01T02:00:00.000Z',
      lastStatus: 'ok',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.catchUp).toBe('once');
  });

  it('scheduleSchema: projectId обязателен (PROP-141)', () => {
    const base = {
      id: 'sch_1',
      name: 'job',
      enabled: true,
      every: '1h',
      target: { mode: 'bound', sessionId: 's1' },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(scheduleSchema.safeParse({ ...base, projectId: 'proj_1' }).success).toBe(true);
    expect(scheduleSchema.safeParse(base).success).toBe(false);
  });

  it('scheduleInputSchema: projectId необязателен — его выводит сервер (PROP-141)', () => {
    const base = { name: 'x', every: '1h', target: { mode: 'bound', sessionId: 's1' } };
    // Без projectId — валидно: сервер выводит проект из цели.
    expect(scheduleInputSchema.safeParse(base).success).toBe(true);
    expect(scheduleInputSchema.safeParse({ ...base, projectId: 'proj_1' }).success).toBe(true);
    // Пустой projectId в теле — невалидно (сервер подставит проект сам).
    expect(scheduleInputSchema.safeParse({ ...base, projectId: '' }).success).toBe(false);
  });

  it('scheduleInputSchema: catchUp опционален (skip/once)', () => {
    const base = { name: 'x', every: '1h', target: { mode: 'bound', sessionId: 's1' } };
    expect(scheduleInputSchema.safeParse(base).success).toBe(true);
    expect(scheduleInputSchema.safeParse({ ...base, catchUp: 'once' }).success).toBe(true);
    expect(scheduleInputSchema.safeParse({ ...base, catchUp: 'skip' }).success).toBe(true);
    expect(scheduleInputSchema.safeParse({ ...base, catchUp: 'never' }).success).toBe(false);
  });

  it('scheduleJobSchema: запись Job-истории', () => {
    const parsed = scheduleJobSchema.safeParse({
      id: 'job_1',
      scheduleId: 'sch_1',
      scheduleName: 'nightly',
      trigger: 'catchup',
      status: 'skipped',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:00.000Z',
      durationMs: 0,
      target: { mode: 'bound', sessionId: 's1' },
      reason: 'missed',
    });
    expect(parsed.success).toBe(true);

    expect(
      scheduleJobSchema.safeParse({
        id: 'job_2',
        scheduleId: 'sch_1',
        scheduleName: 'nightly',
        trigger: 'other',
        status: 'ok',
        startedAt: 'x',
        finishedAt: 'x',
        durationMs: 0,
        target: { mode: 'bound', sessionId: 's1' },
      }).success,
    ).toBe(false);
  });

  it('scheduleJobSchema: pipeline-Job (ADR-101) — decision/pipelineId/runId', () => {
    const parsed = scheduleJobSchema.safeParse({
      id: 'job_3',
      scheduleId: 'sch_1',
      scheduleName: 'pipeline',
      trigger: 'cron',
      status: 'ok',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:01.000Z',
      durationMs: 1000,
      target: { mode: 'pipeline', projectId: 'proj_1', pipelineId: 'pl_1' },
      decision: 'pipeline',
      pipelineId: 'pl_1',
      runId: 'run_1',
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.runId).toBe('run_1');
  });
});
