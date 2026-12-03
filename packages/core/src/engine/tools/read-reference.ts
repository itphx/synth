import { z } from 'zod';
import type { ToolDefinition, ToolContext, ToolResult } from '@itphx/synth-shared';
import { ToolCapability } from '@itphx/synth-shared';
import type { SessionManager } from '../../sessions/manager.js';
import { isAborted, abortedResult } from './abort.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';

const paramsSchema = z.object({
  session_id: z.string().describe('ID сессии, на которую есть ссылка'),
  message_range: z.array(z.number()).length(2).optional()
    .describe('Диапазон сообщений (seq from..to), если не указан — все сообщения'),
});

export const readSessionReferenceTool: ToolDefinition = {
  name: 'read_session_reference',
  description: 'Читает содержимое referenced-сессии (сессии, на которую есть ссылка). Используй когда видишь в контексте блок session_reference.',
  parameters: paramsSchema,
  capabilities: [ToolCapability.RUNTIME],
  recovery: 'replay',
  async execute(params, ctx: ToolContext): Promise<ToolResult> {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const sessionManager = ctx.extra?.sessionManager as SessionManager | undefined;
    if (!sessionManager) {
      return { content: sm('reference.session_manager_unavailable'), isError: true };
    }

    const p = params as z.infer<typeof paramsSchema>;
    const session = await sessionManager.getSession(p.session_id);
    if (!session) {
      return { content: sm('reference.session_not_found', { id: p.session_id }), isError: true };
    }

    let messages = session.messages.filter((m) => !m.hidden && !m.disabled);
    if (p.message_range && p.message_range.length === 2) {
      const fromSeq = p.message_range[0]!;
      const toSeq = p.message_range[1]!;
      messages = messages.filter((m) => m.seq >= fromSeq && m.seq <= toSeq);
    }

    if (messages.length === 0) {
      return {
        content: sm('reference.no_messages', { id: p.session_id }),
        metadata: { i18n: i18nMeta('reference.no_messages', { id: p.session_id }) },
      };
    }

    const formatted = messages
      .map((m) => {
        const title = `[${m.role}${m.agentRole ? `:${m.agentRole}` : ''}] (seq ${m.seq}${m.author ? `, ${m.author}` : ''})`;
        return `${title}:\n${m.content}\n`;
      })
      .join('\n---\n');

    return { content: sm('reference.session_title', { title: session.title || session.id }) + `\n\n${formatted}` };
  },
};
