import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DATA_DIR } from './config.ts';
import { all, db, get, newId, now, run } from './db.ts';
import type { Row } from './db.ts';
import { SECRET_DIR, SECRET_NAME, SECRET_TEXT, projectRoots } from './attachments.ts';
import { spaceRefusal } from './releases.ts';
import { getChoice } from './settings.ts';
import { addPreview, touchProject } from './store.ts';

/**
 * Hosted sites: an agent publishes a folder of static web files (publish_site), Helm keeps each publish as a version
 * under HELM_DATA/sites/<project>/<name>/<version>/ and the web service serves it (sitesweb.ts) behind the sign-in.
 *
 * - Copied, never linked: every file must be a regular file inside the folder (a symlink is followed only when it
 *   points at a file inside the folder), nothing that looks like a secret (the attachment checks), no bigger than the
 *   project's cap (site_max_mb), and not when the copy would take the disk under the guard's critical level.
 * - Each publish is a new version of the task's preview for the site (kind "site", key "site:<name>"), so the user
 *   steps back through versions like any other preview.
 * - Clean-up (pruneSites, after each publish and at every janitor sweep): a site keeps its last KEEP_VERSIONS versions,
 *   and of those only the ones younger than site_keep_days, the newest always kept. A removed version's row stays
 *   (removed_at), so its older preview version says it is gone instead of failing.
 * No HTTP here: the runner imports this (tools, janitor) and must not pull in the web side.
 */

db.exec(`CREATE TABLE IF NOT EXISTS site_versions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  files INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  task_id TEXT,
  agent_id TEXT,
  preview_id TEXT,
  created_at INTEGER NOT NULL,
  removed_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS site_versions_name ON site_versions(project_id, name, version);`);

export const SITES_DIR = join(DATA_DIR, 'sites');
export const KEEP_VERSIONS = 5;
const DAY = 86_400_000;
export const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_FILES = 20_000;
const SNIFF_BYTES = 1024 * 1024;

export const siteMaxBytes = (projectId: string) => (Number(getChoice(projectId, 'site_max_mb')) || 200) * 1048576;
export const siteKeepDays = (projectId: string) => Number(getChoice(projectId, 'site_keep_days')) || 30;

/** A version's folder. Ids and names are checked before they get here (NAME, newId). */
export const versionDir = (projectId: string, name: string, version: number) => join(SITES_DIR, projectId, name, String(version));
/** The address the user opens: the web service redirects it to the version's files (sitesweb.ts). */
export const siteUrl = (projectId: string, name: string, version?: number) => `/sites/${projectId}/${name}/${version ? `${version}/` : ''}`;

const mb = (n: number) => `${(n / 1048576).toFixed(n < 10 * 1048576 ? 1 : 0)} MB`;

/** The files of a folder to publish, each checked, or why not. Symlinks: followed only to a file inside the folder. */
export function siteFiles(project: Row, folder: string, bases: string[] = []): { root: string; files: { rel: string; abs: string; bytes: number }[]; bytes: number } | { error: string } {
  const tries = isAbsolute(folder) ? [folder] : [...bases, project.path].map((b) => resolve(b, folder));
  const abs = tries.find((t) => {
    try {
      return statSync(t).isDirectory();
    } catch {
      return false;
    }
  });
  if (!abs) return { error: `No folder at ${tries.join(' or ') || folder}. Give the built site's folder (absolute, or relative to your worktree).` };
  const root = realpathSync(abs);
  const within = (base: string, p: string) => p === base || p.startsWith(base.endsWith(sep) ? base : base + sep);
  if (within(realpathSync(DATA_DIR), root)) return { error: `${root} is in Helm's data folder; publish a folder you built.` };
  if (!projectRoots(project.path).some((r) => within(r, root))) return { error: `${root} is outside the project's folder and its worktrees. Build the site in your worktree and publish from there.` };
  if (SECRET_DIR.test(root)) return { error: `${root} looks like a folder of credentials; it is not published.` };
  const cap = siteMaxBytes(project.id);
  const files: { rel: string; abs: string; bytes: number }[] = [];
  let bytes = 0;
  const walk = (dir: string): string | null => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const rel = relative(root, p);
      let st = lstatSync(p);
      let src = p;
      if (st.isSymbolicLink()) {
        let target: string;
        try {
          target = realpathSync(p);
        } catch {
          return `${rel} is a broken symlink.`;
        }
        if (!within(root, target)) return `${rel} is a symlink to ${target}, outside the folder: copy the file in instead.`;
        st = statSync(target);
        if (!st.isFile()) return `${rel} is a symlink to a folder; only files may be linked.`;
        src = target;
      }
      if (st.isDirectory()) {
        if (SECRET_DIR.test(`/${rel}/`)) return `${rel} looks like a folder of credentials; nothing was published.`;
        const why = walk(p);
        if (why) return why;
        continue;
      }
      if (!st.isFile()) return `${rel} is not a regular file.`;
      if (SECRET_NAME.test(name)) return `${rel} looks like credentials or keys; nothing was published. Remove it from the folder.`;
      if (st.size <= SNIFF_BYTES) {
        const head = readFileSync(src);
        if (!head.includes(0) && SECRET_TEXT.test(head.toString('utf8'))) return `${rel} contains what looks like a private key or API token; nothing was published.`;
      }
      bytes += st.size;
      if (bytes > cap) return `The folder is over the site size cap (${mb(cap)}, Setup › Builds). Nothing was published.`;
      files.push({ rel, abs: src, bytes: st.size });
      if (files.length > MAX_FILES) return `Over ${MAX_FILES} files. Nothing was published.`;
    }
    return null;
  };
  const why = walk(root);
  if (why) return { error: why };
  if (!files.some((f) => f.rel === 'index.html')) return { error: `${root} has no index.html at its top; that is the page the site opens on.` };
  return { root, files, bytes };
}

export type PublishInput = { name: string; folder: string; title?: string; caption?: string; task_id?: string | null };

/** Copies the folder as the site's next version and posts it on the task as a version of the site's preview. */
export async function publishSite(project: Row, agentId: string | null, input: PublishInput, bases: string[] = []): Promise<{ version: number; url: string; previewId: string; files: number; bytes: number; removed: number } | { error: string }> {
  const name = input.name.trim().toLowerCase();
  if (!NAME.test(name)) return { error: 'name: lower-case letters, digits and dashes, up to 40 (e.g. "game", "docs-site").' };
  const found = siteFiles(project, input.folder, bases);
  if ('error' in found) return found;
  const space = spaceRefusal(found.bytes);
  if (space) return { error: space.replace('Not attached', 'Not published').replace(', or fail_release', '') };
  const version = Number(get('SELECT MAX(version) AS v FROM site_versions WHERE project_id = ? AND name = ?', project.id, name)?.v ?? 0) + 1;
  const dest = versionDir(project.id, name, version);
  const part = `${dest}.part`;
  rmSync(part, { recursive: true, force: true });
  try {
    for (const f of found.files) {
      const to = join(part, f.rel);
      mkdirSync(dirname(to), { recursive: true });
      await copyFile(f.abs, to);
    }
    rmSync(dest, { recursive: true, force: true });
    renameSync(part, dest);
  } catch (err) {
    rmSync(part, { recursive: true, force: true });
    return { error: `Copying failed: ${(err as Error).message}. Nothing was published.` };
  }
  const id = newId('site');
  run('INSERT INTO site_versions (id, project_id, name, version, files, bytes, task_id, agent_id, created_at) VALUES (?,?,?,?,?,?,?,?,?)', id, project.id, name, version, found.files.length, found.bytes, input.task_id ?? null, agentId, now());
  const url = siteUrl(project.id, name, version);
  const pv = addPreview(project, agentId, {
    kind: 'site',
    key: `site:${name}`,
    title: input.title?.trim() || `Site: ${name}`,
    caption: input.caption ?? '',
    content: JSON.stringify({ url, name, version, files: found.files.length, bytes: found.bytes }),
    task_id: input.task_id ?? null,
  });
  if ('error' in pv) return pv;
  run('UPDATE site_versions SET preview_id = ? WHERE id = ?', pv.id, id);
  const removed = pruneSites(project.id);
  touchProject(project.id);
  return { version, url, previewId: pv.id, files: found.files.length, bytes: found.bytes, removed };
}

/** Removes versions past the limits (see the header). Returns how many were removed. */
export function pruneSites(projectId?: string, at = now()): number {
  const rows = projectId
    ? all('SELECT * FROM site_versions WHERE project_id = ? AND removed_at IS NULL ORDER BY project_id, name, version DESC', projectId)
    : all('SELECT * FROM site_versions WHERE removed_at IS NULL ORDER BY project_id, name, version DESC');
  const rank = new Map<string, number>();
  let removed = 0;
  const days = new Map<string, number>();
  for (const r of rows) {
    const site = `${r.project_id}/${r.name}`;
    const i = rank.get(site) ?? 0;
    rank.set(site, i + 1);
    if (i === 0) continue;
    if (!days.has(r.project_id)) days.set(r.project_id, siteKeepDays(r.project_id));
    const old = at - Number(r.created_at) > days.get(r.project_id)! * DAY;
    if (i < KEEP_VERSIONS && !old) continue;
    rmSync(versionDir(r.project_id, r.name, r.version), { recursive: true, force: true });
    run('UPDATE site_versions SET removed_at = ? WHERE id = ?', at, r.id);
    removed++;
  }
  return removed;
}

/** A version to serve: the one named, or the latest kept. */
export function siteVersion(projectId: string, name: string, version: number | null): Row | undefined {
  return version === null
    ? get('SELECT * FROM site_versions WHERE project_id = ? AND name = ? AND removed_at IS NULL ORDER BY version DESC LIMIT 1', projectId, name)
    : get('SELECT * FROM site_versions WHERE project_id = ? AND name = ? AND version = ?', projectId, name, version);
}

/** For the Disk page: each site's kept versions and their bytes. */
export function siteUsage(projectId: string): { name: string; versions: number; bytes: number }[] {
  return all('SELECT name, COUNT(*) AS versions, SUM(bytes) AS bytes FROM site_versions WHERE project_id = ? AND removed_at IS NULL GROUP BY name ORDER BY MAX(created_at) DESC', projectId).map((r) => ({ name: r.name, versions: Number(r.versions), bytes: Number(r.bytes) }));
}
