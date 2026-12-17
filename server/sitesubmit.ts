import type { FastifyInstance, FastifyReply } from 'fastify';
import { pendingAttachments } from './attachments.ts';
import type { Row } from './db.ts';
import { get } from './db.ts';
import { rootAgent, sendToAgent } from './agents.ts';
import { getProject } from './store.ts';
import { getTask } from './tasks.ts';
import { sendThreadMessage } from './taskapi.ts';

/**
 * A published site sends a result back to its task (web/src/siteviewer.tsx). The site itself stays sandboxed with no
 * session (sitesweb.ts): its page posts `{helm: 'submit', …}` to Helm's own page, which shows the user a confirm
 * sheet and, only on the user's Send, uploads the files as pending attachments and calls this with their ids. The
 * message lands as the user's on the task or discussion the site's preview belongs to (the project's general
 * conversation when it has none), and reaches the director like any thread message with files.
 */

export const SUBMIT_LIMITS = { files: 20, bytes: 25 * 1024 * 1024, title: 200, text: 20_000 };

/** What a page may send: pictures, recordings, sound, PDFs, text and archives. Never markup a browser would run, nor unknown binaries. */
const ORDINARY = new Set(['image', 'video', 'audio', 'pdf', 'text']);
const ARCHIVES = new Set(['application/zip', 'application/gzip']);
export const ordinaryFile = (a: Row) => ORDINARY.has(a.kind) || ARCHIVES.has(a.mime);

/** Why these files cannot go with a site's submission, or null. */
export function submitRefusal(rows: Row[]): string | null {
  if (rows.length > SUBMIT_LIMITS.files) return `At most ${SUBMIT_LIMITS.files} files.`;
  const total = rows.reduce((n, a) => n + Number(a.size), 0);
  if (total > SUBMIT_LIMITS.bytes) return `At most ${SUBMIT_LIMITS.bytes / 1024 / 1024} MB in all.`;
  const odd = rows.find((a) => !ordinaryFile(a));
  if (odd) return `${odd.name} is not an ordinary file (${odd.mime}): send pictures, recordings, sound, PDFs, text or archives.`;
  return null;
}

/** The message as the director reads it: which site and version it came from, the page's title, then its text. */
export function submitText(site: { name: string; version: number }, title: string, text: string): string {
  const head = `Sent from the published site "${site.name}" (version ${site.version}) with its Send button, confirmed by the user.`;
  return [head, title ? `**${title}**` : '', text].filter(Boolean).join('\n\n');
}

const bad = (reply: FastifyReply, error: string, code = 400) => reply.code(code).send({ error });

export function registerSiteSubmit(app: FastifyInstance) {
  app.post('/api/previews/:id/site-submit', async (req, reply) => {
    const p: Row | undefined = get('SELECT * FROM previews WHERE id = ?', (req.params as any).id);
    if (!p || p.kind !== 'site') return bad(reply, 'No such site preview', 404);
    let site: { name: string; version: number };
    try {
      site = JSON.parse(p.content);
    } catch {
      return bad(reply, 'This preview is not a site.', 404);
    }
    const b = (req.body ?? {}) as Record<string, unknown>;
    const title = String(b.title ?? '').trim().slice(0, SUBMIT_LIMITS.title);
    const text = String(b.text ?? '').trim();
    if (text.length > SUBMIT_LIMITS.text) return bad(reply, `The text is over ${SUBMIT_LIMITS.text} characters.`);
    const files = pendingAttachments(p.project_id, b.attachments);
    if ('error' in files) return bad(reply, files.error);
    if (!title && !text && !files.rows.length) return bad(reply, 'Empty message');
    const refused = submitRefusal(files.rows);
    if (refused) return bad(reply, refused, 413);
    const message = submitText(site, title, text);
    const task = p.task_id ? getTask(p.task_id) : undefined;
    if (task && task.project_id === p.project_id) {
      await sendThreadMessage(task, message, files.rows);
      return { ok: true, to: task.id };
    }
    const project = getProject(p.project_id);
    if (!project) return bad(reply, 'No such project', 404);
    await sendToAgent(rootAgent(project).id, message, { kind: 'user', name: 'You' }, files.rows, true);
    return { ok: true, to: 'chat' };
  });
}
