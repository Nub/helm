import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ARTIFACT_DIR } from './config.ts';

/**
 * Long Bash output goes to a file: a result stays in the context and is re-read on every later call, so a result over
 * BASH_CAP characters is written whole to the task's output folder and the agent sees its first lines, its last
 * TAIL_LINES lines, the line count and the path, to grep or Read the part it needs.
 *
 * Applied by the PostToolUse hook (runtime.ts), which can replace a successful call's output. A failed command (non-zero
 * exit) reaches PostToolUseFailure, which cannot: Claude Code already cuts those to about 10k characters keeping both
 * ends, so a failure keeps more of its tail than a success does.
 */

export const BASH_CAP = 4000;
const HEAD_LINES = 15;
const HEAD_CHARS = 1200;
const TAIL_LINES = 60;
const TAIL_CHARS = 2600;
/** Output files older than this are removed when a new one is written. */
const KEEP_MS = 3 * 24 * 3600_000;

/** The folder a project's stored command output goes in (one sub-folder per task, or per agent without one). */
export function outputDir(projectId: string): string {
  const dir = join(ARTIFACT_DIR, 'output', projectId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** The first lines of `text` within `chars`. */
function head(lines: string[], n: number, chars: number): string[] {
  const out: string[] = [];
  let len = 0;
  for (const line of lines.slice(0, n)) {
    if (len + line.length > chars) {
      if (!out.length) out.push(`${line.slice(0, chars)}…`);
      break;
    }
    out.push(line);
    len += line.length + 1;
  }
  return out;
}

/** The last lines of `text` within `chars`. */
function tail(lines: string[], n: number, chars: number): string[] {
  const out: string[] = [];
  let len = 0;
  for (const line of lines.slice(-n).reverse()) {
    if (len + line.length > chars) {
      if (!out.length) out.push(`…${line.slice(-chars)}`);
      break;
    }
    out.unshift(line);
    len += line.length + 1;
  }
  return out;
}

/** The text that replaces `text` (stored at `path`): head, a marker with the counts and the path, tail. */
export function cutText(text: string, path: string): string {
  const lines = text.replace(/\n$/, '').split('\n');
  const h = head(lines, HEAD_LINES, HEAD_CHARS);
  const t = tail(lines.slice(h.length), TAIL_LINES, TAIL_CHARS);
  const skipped = lines.length - h.length - t.length;
  return [
    ...h,
    `[… ${skipped} lines not shown. Whole output (${lines.length} lines, ${text.length} characters) is in ${path}: grep or Read the part you need.]`,
    ...t,
  ].join('\n');
}

function prune(dir: string) {
  const cutoff = Date.now() - KEEP_MS;
  for (const sub of safeList(dir)) {
    const d = join(dir, sub);
    for (const f of safeList(d)) {
      try {
        if (statSync(join(d, f)).mtimeMs < cutoff) rmSync(join(d, f), { force: true });
      } catch {}
    }
    if (!safeList(d).length) rmSync(d, { recursive: true, force: true });
  }
}

const safeList = (dir: string) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/**
 * A Bash call's output (the tool's response) cut to BASH_CAP: the full text stored under the project's output folder,
 * in `owner`'s sub-folder (its task, or the agent), named for the call. Null when it fits, is an image or runs in the
 * background (its output is already a file).
 */
export function capBashOutput(resp: unknown, projectId: string, owner: string, toolUseId: string): Record<string, unknown> | null {
  if (!resp || typeof resp !== 'object') return null;
  const r = resp as Record<string, unknown>;
  if (r.isImage || r.backgroundTaskId) return null;
  const stdout = typeof r.stdout === 'string' ? r.stdout : '';
  const stderr = typeof r.stderr === 'string' ? r.stderr : '';
  const text = stderr ? (stdout ? `${stdout.replace(/\n$/, '')}\n${stderr}` : stderr) : stdout;
  if (text.length <= BASH_CAP) return null;
  const root = outputDir(projectId);
  const dir = join(root, owner.replace(/[^\w.-]/g, '_'));
  const path = join(dir, `${toolUseId.replace(/[^\w.-]/g, '_')}.txt`);
  try {
    mkdirSync(dir, { recursive: true });
    prune(root);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, text);
  } catch {
    return null;
  }
  return { ...r, stdout: cutText(text, path), stderr: '' };
}
