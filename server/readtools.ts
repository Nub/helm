import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { all, get } from './db.ts';
import { ARTIFACT_DIR } from './config.ts';
import { findTask } from './tasks.ts';
import { relatedHits } from './related.ts';
import { clockText } from './clock.ts';
import type { ToolAccess } from './tools.ts';

const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });

export const THREAD_PAGE = 20;
export const MSG_CHARS = 600;
export const PREVIEW_CHARS = 6000;

/** A page of a task's or discussion's thread, newest first. */
export function renderThread(taskId: string, page = 1): string {
  const total = get('SELECT COUNT(*) AS n FROM task_messages WHERE task_id = ?', taskId)!.n as number;
  if (!total) return 'No messages.';
  const pages = Math.ceil(total / THREAD_PAGE);
  const p = Math.max(1, Math.min(page, pages));
  const rows = all('SELECT author, author_name, kind, body, created_at FROM task_messages WHERE task_id = ? ORDER BY id DESC LIMIT ? OFFSET ?', taskId, THREAD_PAGE, (p - 1) * THREAD_PAGE);
  const lines = rows.map((r) => {
    const b = String(r.body);
    return `- ${clockText(r.created_at)} · ${r.author_name || r.author}${r.kind === 'message' ? '' : ` (${r.kind})`}: ${b.length > MSG_CHARS ? `${b.slice(0, MSG_CHARS)}… (${b.length} characters)` : b}`;
  });
  return [`Messages ${(p - 1) * THREAD_PAGE + 1}-${(p - 1) * THREAD_PAGE + rows.length} of ${total}, newest first.${p < pages ? ` Older: page ${p + 1}.` : ''}`, ...lines].join('\n');
}

/** The text of a preview, capped; an image or page gives its file. */
export function renderPreview(pv: Record<string, any>): string {
  const head = `${pv.title} · ${pv.kind}${pv.caption ? ` · ${pv.caption}` : ''}`;
  const path = pv.file ? `${ARTIFACT_DIR}/${pv.file}` : '';
  if (pv.kind === 'markdown' || pv.kind === 'text' || pv.kind === 'chart' || pv.kind === 'html') {
    const c = String(pv.content ?? '');
    if (c) return `${head}\n${c.length > PREVIEW_CHARS ? `${c.slice(0, PREVIEW_CHARS)}\n… cut at ${PREVIEW_CHARS} of ${c.length} characters${path ? `; the rest: ${path}` : ''}` : c}`;
  }
  if (path) return `${head}\nFile: ${path} (open it with Read)`;
  const c = String(pv.content ?? '');
  return c ? `${head}\n${c.length > PREVIEW_CHARS ? `${c.slice(0, PREVIEW_CHARS)}\n… cut at ${PREVIEW_CHARS} of ${c.length} characters` : c}` : `${head}\nNo text or file.`;
}

export function readTools(agentId: string, access: ToolAccess): any[] {
  const me = () => get('SELECT * FROM agents WHERE id = ?', agentId)!;
  return [
    tool(
      'read_thread',
      "Read a task's or discussion's messages, newest first, with author and time, 20 per page.",
      { task: z.string().min(1).describe('Task or discussion id'), page: z.number().int().min(1).optional() },
      async ({ task, page }) => {
        const t = findTask(me().project_id, task);
        if (!t) return fail(`No task or discussion "${task}" on this project.`);
        if (!access.manager && me().task_id !== t.id) {
          const mine = me().task_id ? get('SELECT * FROM tasks WHERE id = ?', me().task_id) : undefined;
          const named = new Set(String((mine as any)?.description ?? '').match(/(?<=\[\[)[a-z]+_[0-9a-f]+/g) ?? []);
          if (mine) for (const h of relatedHits(mine as any)) if (h.kind !== 'decision') named.add(h.row.id);
          if (!named.has(t.id)) return fail('You may read the thread of your own task, or one its brief names with [[id]]; this one is not named there.');
        }
        return ok(renderThread(t.id, page));
      },
    ) as any,
    tool(
      'read_preview',
      "Read a preview's text (markdown, text, chart; capped); for an image, its path to open with Read.",
      { id: z.string().min(1) },
      async ({ id }) => {
        const pv = get('SELECT * FROM previews WHERE id = ? AND project_id = ?', id, me().project_id);
        return pv ? ok(renderPreview(pv)) : fail(`No preview ${id} on this project.`);
      },
    ) as any,
  ];
}
