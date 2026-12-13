import { describe, expect, it } from 'vitest';
import type {
  ContextFileRepository,
  DictionaryRepository,
  DocumentRepository,
  McpRegistryRepository,
  ProtectedPathsRepository,
  SecretPatternRepository,
  SkillBundleRepository,
} from '../ports/index.js';
import {
  MCP_INSTANCE_SCOPE_FORBIDDEN,
  MCP_PROJECT_SCOPE_REQUIRED,
  MCP_PROJECT_STDIO_FORBIDDEN,
  MCP_SCOPE_IMMUTABLE,
  type McpServerConfig,
  type SkillBundle,
} from '@itphx/synth-shared';

const mcpConfig = { command: 'echo' } as unknown as McpServerConfig;

/** PROP-146: конфиги валидируемых транспортов (проектный скоуп запрещает stdio). */
const mcpHttpConfig: McpServerConfig = { type: 'http', url: 'https://mcp.example.com/mcp' };
const mcpStdioConfig: McpServerConfig = { type: 'stdio', command: 'node', args: ['server.js'] };

const bundle = (name: string): SkillBundle =>
  ({ name, description: `bundle ${name}`, skills: ['a'] }) as unknown as SkillBundle;

/** Паспорт порта `McpRegistryRepository`: уникальность имени, CRUD, скоуп (PROP-146). */
export function describeMcpRegistryRepository(
  name: string,
  make: () => Promise<{ repo: McpRegistryRepository; dispose?: () => Promise<void> }>,
): void {
  describe(name, () => {
    it('add/get/getByName/update/remove; неизвестный — null/false; list пустого — []', async () => {
      const { repo } = await make();
      expect(await repo.list()).toEqual([]);
      expect(await repo.get('none')).toBeNull();
      expect(await repo.getByName('none')).toBeNull();
      expect(await repo.remove('none')).toBe(false);

      const entry = await repo.add({ name: 'srv', config: mcpConfig, origin: 'instance' });
      expect((await repo.get(entry.id))?.name).toBe('srv');
      expect((await repo.getByName('srv'))?.id).toBe(entry.id);

      const updated = await repo.update(entry.id, { enabled: false });
      expect(updated?.enabled).toBe(false);
      expect(await repo.remove(entry.id)).toBe(true);
    });

    it('дубль имени → ошибка; seedFromConfig идемпотентен', async () => {
      const { repo } = await make();
      await repo.add({ name: 'dup', config: mcpConfig, origin: 'instance' });
      await expect(
        repo.add({ name: 'dup', config: mcpConfig, origin: 'instance' }),
      ).rejects.toThrow();

      expect(await repo.seedFromConfig({ seeded: mcpConfig })).toBe(1);
      expect(await repo.seedFromConfig({ seeded: mcpConfig })).toBe(0);
    });

    // PROP-125: режим доставки сервера в локальные сессии гибрида.
    it('remoteMode: дефолт auto, update меняет режим, чтение сохраняет', async () => {
      const { repo } = await make();
      const entry = await repo.add({ name: 'mode', config: mcpConfig, origin: 'instance' });
      expect(entry.remoteMode).toBe('auto');
      expect((await repo.get(entry.id))?.remoteMode).toBe('auto');

      const updated = await repo.update(entry.id, { remoteMode: 'tools' });
      expect(updated?.remoteMode).toBe('tools');
      expect((await repo.get(entry.id))?.remoteMode).toBe('tools');
      expect((await repo.getByName('mode'))?.remoteMode).toBe('tools');
    });

    // PROP-146: проектный скоуп записи (`scopeId` — видимость, имя уникально глобально).
    it('scopeId: instance — null, project — projectId; trust по умолчанию', async () => {
      const { repo } = await make();
      const instance = await repo.add({ name: 'inst-srv', config: mcpHttpConfig, origin: 'instance' });
      expect(instance.scopeId).toBeNull();
      expect(instance.trust).toBe('builtin');

      const project = await repo.add({
        name: 'proj-srv',
        config: mcpHttpConfig,
        origin: 'project',
        scopeId: 'p1',
      });
      expect(project.origin).toBe('project');
      expect(project.scopeId).toBe('p1');
      expect(project.trust).toBe('community');
      expect((await repo.getByName('proj-srv'))?.scopeId).toBe('p1');

      // Имя уникально глобально (осознанное отклонение от `(scopeId, name)`).
      await expect(
        repo.add({ name: 'proj-srv', config: mcpHttpConfig, origin: 'project', scopeId: 'p2' }),
      ).rejects.toThrow();
    });

    it('toScopeMap/toManagerMaps.scopes: карта скоупов по имени', async () => {
      const { repo } = await make();
      await repo.add({ name: 'a', config: mcpHttpConfig, origin: 'instance' });
      await repo.add({ name: 'b', config: mcpHttpConfig, origin: 'project', scopeId: 'p9' });

      expect(await repo.toScopeMap()).toEqual({ a: null, b: 'p9' });
      const maps = await repo.toManagerMaps();
      expect(maps.scopes).toEqual({ a: null, b: 'p9' });
      expect(maps.origins).toEqual({ a: 'instance', b: 'project' });
      // Сид новых проектов — только instance-записи.
      expect(maps.defaults).toEqual([]);
    });

    it('правила скоупа: stdio в проекте, project без scopeId, instance со scopeId', async () => {
      const { repo } = await make();

      await expect(
        repo.add({ name: 'bad-stdio', config: mcpStdioConfig, origin: 'project', scopeId: 'p1' }),
      ).rejects.toMatchObject({ code: MCP_PROJECT_STDIO_FORBIDDEN });

      await expect(
        repo.add({ name: 'no-scope', config: mcpHttpConfig, origin: 'project' }),
      ).rejects.toMatchObject({ code: MCP_PROJECT_SCOPE_REQUIRED });

      await expect(
        repo.add({ name: 'inst-scope', config: mcpHttpConfig, origin: 'instance', scopeId: 'p1' }),
      ).rejects.toMatchObject({ code: MCP_INSTANCE_SCOPE_FORBIDDEN });

      // Отклонённые записи не появились в реестре.
      expect(await repo.list()).toEqual([]);
    });

    it('скоуп неизменяем: update не переводит запись между instance и project', async () => {
      const { repo } = await make();
      const instance = await repo.add({ name: 'fixed', config: mcpHttpConfig, origin: 'instance' });

      await expect(repo.update(instance.id, { origin: 'project', scopeId: 'p1' })).rejects.toMatchObject({
        code: MCP_SCOPE_IMMUTABLE,
      });
      // «Эхо» неизменённого скоупа не ошибка (round-trip из UI/старых клиентов).
      expect((await repo.update(instance.id, { origin: 'instance', scopeId: null }))?.scopeId).toBeNull();
      expect((await repo.getByName('fixed'))?.origin).toBe('instance');
    });
  });
}

/** Паспорт порта `SkillBundleRepository`. */
export function describeSkillBundleRepository(
  name: string,
  make: () => Promise<{ repo: SkillBundleRepository; dispose?: () => Promise<void> }>,
): void {
  describe(name, () => {
    it('set/get/list/remove; неизвестный — undefined/false; list пустого — []', async () => {
      const { repo } = await make();
      expect(await repo.list()).toEqual([]);
      expect(await repo.get('none')).toBeUndefined();
      expect(await repo.remove('none')).toBe(false);

      await repo.set(bundle('one'));
      expect((await repo.get('one'))?.description).toBe('bundle one');
      expect((await repo.list()).map((b) => b.name)).toEqual(['one']);
      expect(await repo.remove('one')).toBe(true);
      expect(await repo.list()).toEqual([]);
    });
  });
}

/** Паспорт порта `DictionaryRepository`: система + пользовательский override. */
export function describeDictionaryRepository(
  name: string,
  make: () => Promise<{ repo: DictionaryRepository; dispose?: () => Promise<void> }>,
): void {
  describe(name, () => {
    it('системные словари читаются, категории/языки валидируются', async () => {
      const { repo } = await make();
      expect(repo.isValidLanguage('ru')).toBe(true);
      expect(repo.isValidLanguage('xx')).toBe(false);
      expect(repo.isKnownCategory('coding')).toBe(true);
      expect(repo.isKnownCategory('unknown-category')).toBe(false);
      expect(Array.isArray(repo.getKeywords('coding', 'ru'))).toBe(true);
      expect(repo.getDictionary('unknown-category', 'ru')).toBeNull();
    });

    it('saveUserDictionary создаёт override, deleteUserDictionary его снимает', async () => {
      const { repo } = await make();
      const saved = await repo.saveUserDictionary('coding', 'ru', { keywords: ['synthkey'] });
      expect(saved?.source).toBe('user');
      expect(repo.getKeywords('coding', 'ru')).toContain('synthkey');

      const reset = await repo.deleteUserDictionary('coding', 'ru');
      expect(reset?.source).toBe('system');
      expect(repo.getKeywords('coding', 'ru')).not.toContain('synthkey');
    });
  });
}

/**
 * Паспорт порта `DocumentRepository<T>` (ADR-096, W2.4): round-trip по ключу,
 * `list`/`delete`, вложенные ключи (`provider/model`), независимость значений.
 */
export function describeDocumentRepository<T>(
  name: string,
  make: () => Promise<{ repo: DocumentRepository<T>; dispose?: () => Promise<void> }>,
  makeValue: (key: string) => T,
): void {
  describe(name, () => {
    it('load отсутствующего — null, exists — false; save/load round-trip', async () => {
      const { repo } = await make();
      expect(await repo.load('missing')).toBeNull();
      expect(await repo.exists('missing')).toBe(false);

      await repo.save('alpha', makeValue('alpha'));
      expect(await repo.exists('alpha')).toBe(true);
      expect(await repo.load('alpha')).toEqual(makeValue('alpha'));
    });

    it('list пустого — []; delete идемпотентен', async () => {
      const { repo } = await make();
      expect(await repo.list()).toEqual([]);

      await repo.save('a', makeValue('a'));
      await repo.save('b', makeValue('b'));
      expect((await repo.list()).length).toBe(2);

      await repo.delete('a');
      expect(await repo.load('a')).toBeNull();
      expect(await repo.exists('a')).toBe(false);
      await expect(repo.delete('a')).resolves.toBeUndefined();
      expect((await repo.list()).length).toBe(1);
    });

    it('вложенные ключи (`provider/model`) поддерживаются', async () => {
      const { repo } = await make();
      await repo.save('ollama/llama3', makeValue('ollama/llama3'));
      expect(await repo.load('ollama/llama3')).toEqual(makeValue('ollama/llama3'));
      expect((await repo.list()).length).toBe(1);
    });

    /**
     * `listEntries` — ключи вместе со значениями: у legacy-записей моделей ключ
     * не совпадает с `value.id` (`models/clef-flash.json` при
     * `id: 'owu-systemone/clef-flash'`), и без ключей такую запись нельзя ни
     * переписать, ни удалить по id из списка.
     */
    it('listEntries отдаёт ключи вместе со значениями (ключ ≠ value.id)', async () => {
      const { repo } = await make();
      await repo.save('legacy-key', makeValue('p1/m1'));
      await repo.save('p1/m2', makeValue('p1/m2'));

      const entries = await repo.listEntries?.();
      expect(entries).toBeDefined();
      const byKey = new Map(entries!.map((entry) => [entry.key, entry.value]));
      expect([...byKey.keys()].sort()).toEqual(['legacy-key', 'p1/m2']);
      expect(byKey.get('legacy-key')).toEqual(makeValue('p1/m1'));
      // `list()` остаётся списком значений — контракт не меняется.
      expect((await repo.list()).length).toBe(2);
    });

    it('значение независимо от стора: load возвращает новую копию', async () => {
      const { repo } = await make();
      const value = makeValue('c');
      await repo.save('c', value);
      const first = await repo.load('c');
      const second = await repo.load('c');
      expect(first).toEqual(value);
      if (first !== null && typeof first === 'object') {
        expect(first).not.toBe(second);
        expect(first).not.toBe(value);
      }
    });
  });
}

/**
 * Паспорт порта `ContextFileRepository` (ADR-069/ADR-070, ADR-096, ADR-116).
 *
 * Проверяется поведение, общее для file/memory/PG:
 * - `listAllFiles` — массив (системные промпты образа + пользовательские файлы),
 *   `systemPromptsDir` — непустая строка (корень промптов; у in-memory —
 *   виртуальный);
 * - `getEnabledFiles`/`setEnabledFiles` — процесс-локальный список включённых файлов;
 * - сохранение/чтение/удаление/восстановление пользовательского файла;
 * - после `saveFile` файл виден в `listAllFiles` с той же категорией и размером;
 * - системные промпты читаются (геттеры возвращают строку/null, но не бросают).
 */
export function describeContextFileRepository(
  name: string,
  make: () => Promise<{ repo: ContextFileRepository; dispose?: () => Promise<void> }>,
): void {
  describe(name, () => {
    it('listAllFiles — массив; enabled-файлы round-trip; systemPromptsDir задан', async () => {
      const { repo } = await make();
      expect(Array.isArray(repo.listAllFiles())).toBe(true);
      expect(typeof repo.systemPromptsDir).toBe('string');
      expect(repo.systemPromptsDir.length).toBeGreaterThan(0);
      repo.setEnabledFiles(['SOUL.md']);
      expect(repo.getEnabledFiles()).toEqual(['SOUL.md']);
    });

    it('saveFile/getFile/deleteFile/restoreFile для user-категории', async () => {
      const { repo } = await make();
      expect(repo.getFile('CUSTOM.md', 'user')).toBeNull();
      expect(await repo.saveFile('CUSTOM.md', '# custom', 'user')).toBe(true);
      const read = repo.getFile('CUSTOM.md', 'user');
      expect(read?.content).toBe('# custom');
      expect(read?.isSystem).toBe(false);
      expect(read?.isOverridden).toBe(true);

      // Восстановление = снятие override.
      expect(await repo.restoreFile('CUSTOM.md', 'user')).toBe(true);
      expect(repo.getFile('CUSTOM.md', 'user')).toBeNull();
      // Повторное удаление — false (нечего снимать).
      expect(await repo.deleteFile('CUSTOM.md', 'user')).toBe(false);

      expect(await repo.saveFile('CUSTOM.md', '# again', 'user')).toBe(true);
      expect(await repo.deleteFile('CUSTOM.md', 'user')).toBe(true);
      expect(repo.getFile('CUSTOM.md', 'user')).toBeNull();
    });

    it('сохранённый файл виден в listAllFiles (категория/размер)', async () => {
      const { repo } = await make();
      await repo.saveFile('NOTES.md', 'заметка', 'user');
      await repo.saveFile('MY_ROLE.md', 'роль', 'role');

      const files = repo.listAllFiles();
      const notes = files.find((file) => file.category === 'user' && file.filename === 'NOTES.md');
      expect(notes).toBeDefined();
      expect(notes?.isSystem).toBe(false);
      expect(notes?.size).toBe(Buffer.byteLength('заметка', 'utf-8'));

      const role = files.find((file) => file.category === 'role' && file.filename === 'MY_ROLE.md');
      expect(role).toBeDefined();
      expect(role?.isSystem).toBe(false);
      expect(role?.enabled).toBe(false);
    });

    it('системные промпты читаются (геттеры не бросают)', async () => {
      const { repo } = await make();
      expect(typeof repo.getRules('ru')).toBe('string');
      expect(typeof repo.getModePolicy('ru') === 'string' || repo.getModePolicy('ru') === null).toBe(true);
      expect(typeof repo.getClassificationInstructions('ru')).toBe('string');
    });
  });
}

/** Паспорт порта `SecretPatternRepository`: дефолт / override / сброс. */
export function describeSecretPatternRepository(
  name: string,
  make: () => Promise<{ repo: SecretPatternRepository; dispose?: () => Promise<void> }>,
): void {
  describe(name, () => {
    it('дефолтные паттерны непусты; savePatterns включает override; reset снимает', async () => {
      const { repo } = await make();
      expect(repo.getDefaultPatterns().length).toBeGreaterThan(0);
      expect(repo.hasOverride()).toBe(false);
      expect(repo.getPatterns()).toEqual(repo.getDefaultPatterns());

      expect(await repo.savePatterns([{ type: 'custom', regex: 'SECRET_[A-Z]+' }])).toBe(true);
      expect(repo.hasOverride()).toBe(true);
      expect(repo.getPatterns()).toEqual([{ type: 'custom', regex: 'SECRET_[A-Z]+' }]);
      expect(repo.getRawPatterns().isOverridden).toBe(true);

      expect(await repo.reset()).toBe(true);
      expect(repo.hasOverride()).toBe(false);
      expect(await repo.reset()).toBe(false);
    });
  });
}

/** Паспорт порта `ProtectedPathsRepository`: базовая/эффективная политика и сброс. */
export function describeProtectedPathsRepository(
  name: string,
  make: () => Promise<{ repo: ProtectedPathsRepository; dispose?: () => Promise<void> }>,
): void {
  describe(name, () => {
    it('getBase/getPolicy/getRaw без override; reset без override — false', async () => {
      const { repo } = await make();
      expect(repo.hasOverride()).toBe(false);
      expect(await repo.reset()).toBe(false);
      expect(repo.getOverride()).toBeNull();

      const base = repo.getBase();
      expect(Array.isArray(base.deniedPaths)).toBe(true);
      expect(Array.isArray(repo.getPolicy().deniedPaths)).toBe(true);
      expect(repo.getRaw().isOverridden).toBe(false);
    });

    it('savePolicy добавляет путь; reset возвращает к базе', async () => {
      const { repo } = await make();
      const base = repo.getBase();
      const effective = { ...base, deniedPaths: [...base.deniedPaths, '/tmp/secret-blob'] };
      expect(await repo.savePolicy(effective)).toBe(true);
      expect(repo.hasOverride()).toBe(true);
      expect(repo.getPolicy().deniedPaths).toContain('/tmp/secret-blob');

      expect(await repo.reset()).toBe(true);
      expect(repo.getPolicy().deniedPaths).not.toContain('/tmp/secret-blob');
    });
  });
}
