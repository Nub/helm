import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, sep } from 'node:path';
import { DATA_DIR } from './config.ts';
import { get } from './db.ts';
import type { Row } from './db.ts';
import { getProject } from './store.ts';
import { checkAgentFile, projectRoots } from './attachments.ts';
import { codexCall, gptAvailable } from './codex.ts';
import type { GptResult } from './codex.ts';

/**
 * GPT media tools (Spec: GPT as a secondary model): inspect_media (GPT looks at images, or a video as frames ffmpeg
 * picks, and answers a question) and make_image (GPT draws an image, written where the agent says). Both go through
 * codexCall, so each call is a gpt_calls row whose subject is the agent's task: Telemetry counts it as GPT usage, apart
 * from Claude's tokens. They are offered only while Codex is signed in (makeHelmServer leaves them out otherwise) and
 * always deferred behind tool search; a call after the sign-in went away says so in one line.
 */

export const MEDIA_TOOL_NAMES = new Set(['inspect_media', 'make_image']);
export const NOT_SIGNED_IN = 'GPT is not signed in to Codex, so the media tools are off: the user signs in on Setup › GPT.';

const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v', '.gif']);
const MAX_FILES = 8;
const MAX_FRAMES = 12;
const DEFAULT_FRAMES = 6;
const MAX_IMAGES_TO_GPT = 24;

function sh(cmd: string, args: string[], timeoutMs = 60_000): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 << 20 }, (e, out, err) =>
      resolve({ code: e ? Number((e as { code?: number }).code ?? 1) || 1 : 0, out: String(out), err: String(err) }),
    );
  });
}

/** A video's length in seconds, or null when ffprobe cannot tell (or it is a still image). */
async function duration(path: string): Promise<number | null> {
  const r = await sh('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path]);
  const d = Number(r.out.trim());
  return r.code === 0 && Number.isFinite(d) && d > 0 ? d : null;
}

/** The times to take frames at: the agent's own (within the video), else `n` evenly spaced, each in the middle of its slice. */
export function frameTimes(dur: number, n: number, at?: number[]): number[] {
  if (at?.length) return [...new Set(at.filter((t) => t >= 0 && t <= dur))].sort((a, b) => a - b).slice(0, MAX_FRAMES);
  const k = Math.max(1, Math.min(MAX_FRAMES, Math.round(n)));
  return Array.from({ length: k }, (_, i) => Math.round(((i + 0.5) * dur * 1000) / k) / 1000);
}

/** Frames of a video as JPEGs in `dir` (at most 1280 px wide), with the time of each. */
async function extractFrames(video: string, dir: string, times: number[], tag: string): Promise<{ path: string; t: number }[] | { error: string }> {
  const out: { path: string; t: number }[] = [];
  for (const [i, t] of times.entries()) {
    const p = join(dir, `${tag}-${String(i + 1).padStart(2, '0')}.jpg`);
    const r = await sh('ffmpeg', ['-v', 'error', '-y', '-ss', String(t), '-i', video, '-frames:v', '1', '-vf', "scale='min(1280,iw)':-2", '-q:v', '3', p]);
    if (r.code !== 0 || !existsSync(p)) return { error: `ffmpeg could not take a frame at ${t} s from ${basename(video)}: ${r.err.trim().split('\n').at(-1) ?? ''}` };
    out.push({ path: p, t });
  }
  return out;
}

const inside = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** Where make_image may write: a new or existing file in the project folder, its worktrees or /tmp, never in Helm's data. */
export function checkOutputPath(project: Row, path: string): { path: string } | { error: string } {
  let dir: string;
  try {
    dir = realpathSync(dirname(path));
  } catch {
    return { error: `The folder ${dirname(path)} does not exist.` };
  }
  const real = join(dir, basename(path));
  if (inside(real, realpathSync(DATA_DIR))) return { error: `${path} is inside Helm's data folder: write it in your worktree or /tmp.` };
  if (![...projectRoots(project.path), realpathSync(tmpdir()), '/tmp'].some((r) => inside(real, r))) return { error: `${path} is outside the project folder, its worktrees and /tmp.` };
  if (existsSync(real) && !statSync(real).isFile()) return { error: `${path} is not a file.` };
  if (!IMAGE_EXT.has(extname(real).toLowerCase())) return { error: `${path} needs an image extension (.png, .jpg, .webp).` };
  return { path: real };
}

const why = (r: GptResult) =>
  r.outcome === 'not_signed_in' ? NOT_SIGNED_IN : r.outcome === 'limit' ? `GPT's plan limit is reached: ${r.error}` : r.outcome === 'timeout' ? `GPT did not answer in time: ${r.error}` : `GPT failed: ${r.error}`;
const usageText = (r: GptResult) => (r.usage ? ` (GPT: ${r.usage.input + r.usage.output} tokens, ${Math.round(r.ms / 1000)} s)` : '');

export function mediaTools(agentId: string) {
  const me = () => get('SELECT * FROM agents WHERE id = ?', agentId)!;
  /** Relative paths are taken from the agent's worktree, else the project folder. */
  const resolve = (a: Row, project: Row, p: string) => {
    if (isAbsolute(p)) return p;
    const wt = get("SELECT path FROM artifacts WHERE agent_id = ? AND kind = 'worktree' AND removed_at IS NULL ORDER BY created_at DESC LIMIT 1", a.id);
    return join(wt?.path ?? project.path, p);
  };
  const subject = (a: Row) => a.task_id ?? a.id;

  return [
    tool(
      'inspect_media',
      'Ask GPT about images or video: it looks at them and answers your question in text. Use it to judge a visual result (does this screenshot or render look right, what is wrong in it), compare renders, or check an animation. Videos are sent as frames ffmpeg takes: evenly spaced (frames, default 6, at most 12) or at the times you give (seconds). Files: in the project, your worktree or /tmp. Ask a precise question; GPT sees only these files and your question.',
      {
        paths: z.array(z.string().min(1).max(1000)).min(1).max(MAX_FILES).describe('Image or video files (absolute, or relative to your worktree)'),
        question: z.string().min(1).max(4000),
        frames: z.number().int().min(1).max(MAX_FRAMES).optional().describe(`Video frames to send, evenly spaced (default ${DEFAULT_FRAMES})`),
        at: z.array(z.number().min(0)).max(MAX_FRAMES).optional().describe('Video: take frames at these times in seconds instead'),
      },
      async (input) => {
        if (!gptAvailable()) return fail(NOT_SIGNED_IN);
        const a = me();
        const project = getProject(a.project_id);
        if (!project) return fail('No project.');
        const tmp = mkdtempSync(join(tmpdir(), 'helm-media-'));
        try {
          const images: string[] = [];
          const parts: string[] = [];
          for (const [i, raw] of input.paths.entries()) {
            const c = checkAgentFile(project, resolve(a, project, raw));
            if ('error' in c) return fail(c.error);
            const ext = extname(c.path).toLowerCase();
            const dur = VIDEO_EXT.has(ext) || !IMAGE_EXT.has(ext) ? await duration(c.path) : null;
            if (dur == null || (ext === '.gif' && !input.at?.length && !input.frames)) {
              if (!IMAGE_EXT.has(ext)) return fail(`${basename(c.path)} is neither an image nor a video ffmpeg can read.`);
              images.push(c.path);
              parts.push(`File ${i + 1}, ${basename(c.path)}: image ${images.length}.`);
              continue;
            }
            const times = frameTimes(dur, input.frames ?? DEFAULT_FRAMES, input.at);
            if (!times.length) return fail(`None of the times given are inside ${basename(c.path)}, which is ${dur.toFixed(2)} s long.`);
            const frames = await extractFrames(c.path, tmp, times, `f${i + 1}`);
            if ('error' in frames) return fail(frames.error);
            const first = images.length + 1;
            images.push(...frames.map((f) => f.path));
            parts.push(`File ${i + 1}, ${basename(c.path)}: a video of ${dur.toFixed(2)} s, sent as images ${first} to ${images.length}, frames at ${frames.map((f) => `${f.t} s`).join(', ')}.`);
          }
          if (images.length > MAX_IMAGES_TO_GPT) return fail(`That is ${images.length} images; send at most ${MAX_IMAGES_TO_GPT} (fewer files or frames).`);
          const prompt = [
            'You are looking at media for a software agent that cannot see it well itself. Answer its question from the attached images only, concretely and briefly. Do not run commands or edit files.',
            ...parts,
            '',
            `Question: ${input.question}`,
          ].join('\n');
          const r = await codexCall('inspect_media', prompt, { project: a.project_id, subject: subject(a), images, timeoutMs: 300_000 });
          if (r.outcome !== 'ok') return fail(why(r));
          return ok(`${r.text.trim() || '(GPT gave no answer.)'}${usageText(r)}`);
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      },
      { annotations: { readOnlyHint: true }, searchHint: 'GPT look at screenshot image video render compare' },
    ) as any,
    tool(
      'make_image',
      'Have GPT make an image: a mockup, icon, concept or game art. It is written to the path you give (in your worktree, the project or /tmp; .png, .jpg or .webp), so you can post it with post_preview. Reference images (screens, sketches, style samples) guide it. Describe what to draw in detail.',
      {
        prompt: z.string().min(1).max(8000).describe('What to draw'),
        path: z.string().min(1).max(1000).describe('Where to write the image (absolute, or relative to your worktree)'),
        references: z.array(z.string().min(1).max(1000)).max(MAX_FILES).optional().describe('Reference images'),
        size: z.string().regex(/^\d{2,4}x\d{2,4}$/).optional().describe('Width x height in pixels, e.g. 1024x1024 (default) or 1536x1024'),
      },
      async (input) => {
        if (!gptAvailable()) return fail(NOT_SIGNED_IN);
        const a = me();
        const project = getProject(a.project_id);
        if (!project) return fail('No project.');
        const out = checkOutputPath(project, resolve(a, project, input.path));
        if ('error' in out) return fail(out.error);
        const refs: string[] = [];
        for (const raw of input.references ?? []) {
          const c = checkAgentFile(project, resolve(a, project, raw));
          if ('error' in c) return fail(c.error);
          refs.push(c.path);
        }
        const size = input.size ?? '1024x1024';
        const prompt = [
          'Generate one image with your image generation tool. Do not run commands or edit files; just make the image.',
          `Size: ${size} pixels.`,
          refs.length ? `Use the ${refs.length} attached image${refs.length === 1 ? '' : 's'} as reference.` : '',
          '',
          input.prompt,
        ].filter((l, i) => l || i === 3).join('\n');
        const r = await codexCall('make_image', prompt, { project: a.project_id, subject: subject(a), images: refs, timeoutMs: 600_000 });
        if (r.outcome !== 'ok') return fail(why(r));
        // Codex keeps a session's images under generated_images/<thread id>; prefer those over another call's.
        const made = r.images.filter((p) => r.threadId && p.includes(`${sep}${r.threadId}${sep}`));
        const src = (made.length ? made : r.images).filter((p) => IMAGE_EXT.has(extname(p).toLowerCase())).at(-1);
        if (!src) return fail(`GPT made no image.${r.text ? ` It said: ${r.text.trim().slice(0, 600)}` : ''}`);
        if (extname(src).toLowerCase() === extname(out.path).toLowerCase()) copyFileSync(src, out.path);
        else {
          const c = await sh('ffmpeg', ['-v', 'error', '-y', '-i', src, out.path]);
          if (c.code !== 0) return fail(`Could not convert the image to ${extname(out.path)}: ${c.err.trim()}`);
        }
        const dims = await sh('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=s=x:p=0', out.path]);
        const wh = dims.code === 0 && dims.out.trim() ? `, ${dims.out.trim()}` : '';
        return ok(`Wrote ${out.path}${wh}${usageText(r)}. Post it with post_preview to show it.${r.text.trim() ? ` GPT said: ${r.text.trim().slice(0, 400)}` : ''}`);
      },
      { searchHint: 'GPT generate draw image mockup icon art' },
    ) as any,
  ];
}
