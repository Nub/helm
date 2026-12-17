import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { get } from './db.ts';
import { getProject } from './store.ts';
import { publishSite, siteMaxBytes } from './sites.ts';

const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
const size = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** publish_site (sites.ts): a folder of static web files becomes a version of a site Helm serves, shown on the task. */
export function siteTools(agentId: string) {
  const me = () => get('SELECT * FROM agents WHERE id = ?', agentId)!;
  return [
    tool(
      'publish_site',
      'Publish a folder of static web files (a web build: index.html, JS, wasm, assets) as a site Helm serves behind its sign-in, at /sites/<project>/<name>/ (the latest) and /sites/<project>/<name>/<version>/. Each publish is a new version, posted on your task as a preview that opens the site full screen, on phones too. The folder needs index.html at its top and must use relative paths (./app.js, not /app.js). Refused: files outside the folder (symlinks included), anything that looks like a secret, a folder over the size cap. The page runs sandboxed: no cookies, localStorage or Helm API. To send a result back as the user\'s message on this task (after the user confirms): window.parent.postMessage({helm: \'submit\', id, title, text, files: [{name, type, bytes}]}, \'*\') (at most 20 files, 25 MB); the reply is {helm: \'submitted\', id, ok, error?}, and {helm: \'hello\'} answers {helm: \'ready\', submit: true}.',
      {
        name: z.string().min(1).max(40).describe('The site, e.g. "game": lower-case letters, digits and dashes. The same name again is its next version.'),
        folder: z.string().min(1).max(1000).describe('The built folder (absolute, or relative to your worktree)'),
        title: z.string().max(120).optional().describe('The preview\'s title (default "Site: <name>")'),
        caption: z.string().max(600).optional(),
      },
      async (input) => {
        const a = me();
        const project = getProject(a.project_id);
        if (!project) return fail('No project.');
        const wt = get("SELECT path FROM artifacts WHERE agent_id = ? AND kind = 'worktree' AND removed_at IS NULL ORDER BY created_at DESC LIMIT 1", agentId);
        const res = await publishSite(project, agentId, { ...input, task_id: a.task_id ?? null }, [wt?.path].filter(Boolean) as string[]);
        if ('error' in res) return fail(res.error);
        const gone = res.removed ? ` ${res.removed} old version${res.removed === 1 ? '' : 's'} removed.` : '';
        return ok(`Published ${input.name} version ${res.version} (${res.files} files, ${size(res.bytes)}; cap ${size(siteMaxBytes(project.id))}): ${res.url}. Preview [[${res.previewId}]] opens it.${gone}`);
      },
    ) as any,
  ];
}
