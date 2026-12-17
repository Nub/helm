import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { config, DATA_DIR } from './config.ts';
import { addColumn, db, get, newId, now, run } from './db.ts';
import type { Row } from './db.ts';

/**
 * Host transfers: SSH for control and auth, HTTP for the data (the runner's half is hostdataxfer.ts, the web
 * service's endpoints hostdataweb.ts).
 *
 * - A job (a host workspace, hostwork.ts) gets one key when it starts: `<id>.<HMAC>` of a host_keys row, sent to the
 *   host only inside the SSH command that uses it. It opens that job's data and nothing else, and stops working when
 *   the job ends (ended_at), when its workspace is no longer active, or at expires_at at the latest. So SSH access
 *   stays the only way in: whoever does not get a key over SSH cannot fetch code or send files.
 * - Code: a bundle Helm built for the job (host_keys.bundle), fetched with GET /hostdata/<key>/bundle (ranges, so
 *   curl -C - resumes). Outputs: PUT /hostdata/<key>/out/<path>?offset=<n>, only paths of the manifest Helm stored for
 *   the key (host_uploads), each part one chunk at its offset, written into a staging file Helm made; Helm checks the
 *   hash once every part is in (host_upload_parts) and moves the file into the results.
 * - The address a host reaches Helm at: hosts.helm_url, or by default this machine's LAN address and port.
 *
 * Both processes read the tables and the secret (HELM_DATA/hostdata-key); the runner writes keys and manifests, the web
 * service writes received parts.
 */

db.exec(`CREATE TABLE IF NOT EXISTS host_keys (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  bundle TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS host_keys_ws ON host_keys(workspace_id);
CREATE TABLE IF NOT EXISTS host_uploads (
  key_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha TEXT NOT NULL,
  chunk INTEGER NOT NULL,
  PRIMARY KEY (key_id, n)
);
CREATE UNIQUE INDEX IF NOT EXISTS host_uploads_path ON host_uploads(key_id, path);
CREATE TABLE IF NOT EXISTS host_upload_parts (
  key_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  off INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (key_id, n, off)
);
CREATE TABLE IF NOT EXISTS host_mirrors (
  host_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (host_id, project_id)
);
CREATE TABLE IF NOT EXISTS host_out_files (
  host_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  path TEXT NOT NULL,
  sha TEXT NOT NULL,
  size INTEGER NOT NULL,
  file TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (host_id, project_id, path)
);`);
// The URL the host reaches Helm at ('' = the default), and its link speed when last measured (bytes/s).
// The job's Git LFS objects: the project's LFS store and the object ids the key may fetch (JSON).
addColumn('host_keys', 'lfs_dir', 'TEXT');
addColumn('host_keys', 'lfs', 'TEXT');
addColumn('hosts', 'helm_url', "TEXT NOT NULL DEFAULT ''");
addColumn('hosts', 'link_bps', 'INTEGER');
addColumn('hosts', 'link_at', 'INTEGER');

/** A key lasts until its job ends, and never longer than this (the sweep removes workspaces after three days). */
export const KEY_MAX_MS = 3 * 24 * 3600_000;

export const hostDataDir = () => join(DATA_DIR, 'hostdata');
export const stageDir = (keyId: string) => join(hostDataDir(), 'up', keyId);
export const bundleDir = (projectId: string) => join(hostDataDir(), 'bundles', projectId);

let secret: Buffer | null = null;
/** The key secret, made once in HELM_DATA and read by both processes (whichever comes first writes it). */
function keySecret(): Buffer {
  if (secret) return secret;
  const file = join(DATA_DIR, 'hostdata-key');
  for (let i = 0; i < 2; i++) {
    try {
      const s = readFileSync(file);
      if (s.length >= 32) return (secret = s);
    } catch {}
    try {
      mkdirSync(DATA_DIR, { recursive: true });
      writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx' });
    } catch {}
  }
  throw new Error('No host data key secret');
}
const mac = (k: Row) => createHmac('sha256', keySecret()).update(`${k.id}:${k.workspace_id}:${k.expires_at}`).digest('base64url').slice(0, 32);
const KEY = /^(hk_[0-9a-f]{10})\.([A-Za-z0-9_-]{32})$/;

/** The job's key (made when first asked for): the text sent to the host. */
export function keyFor(ws: Row): string {
  let k = get('SELECT * FROM host_keys WHERE workspace_id = ? AND ended_at IS NULL AND expires_at > ? ORDER BY created_at DESC', ws.id, now());
  if (!k) {
    const id = newId('hk');
    run('INSERT INTO host_keys (id, workspace_id, host_id, project_id, created_at, expires_at) VALUES (?,?,?,?,?,?)', id, ws.id, ws.host_id, ws.project_id, now(), now() + KEY_MAX_MS);
    k = get('SELECT * FROM host_keys WHERE id = ?', id)!;
  }
  return `${k.id}.${mac(k)}`;
}
export const keyId = (key: string) => KEY.exec(key)?.[1] ?? null;

/** The key's row when the key is genuine, not ended or expired, and its workspace still active; otherwise null. */
export function checkKey(key: string, at = now()): Row | null {
  const m = KEY.exec(String(key ?? ''));
  if (!m) return null;
  const k = get('SELECT * FROM host_keys WHERE id = ?', m[1]);
  if (!k) return null;
  const want = Buffer.from(mac(k));
  const given = Buffer.from(m[2]);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  if (k.ended_at || !(k.expires_at > at)) return null;
  const w = get("SELECT state, removed_at FROM host_workspaces WHERE id = ?", k.workspace_id);
  if (!w || w.state !== 'active' || w.removed_at) return null;
  return k;
}

/** The job ended: its keys stop working, their manifests and staged files go. */
export function endKeys(workspaceId: string) {
  for (const k of db.prepare('SELECT id FROM host_keys WHERE workspace_id = ? AND ended_at IS NULL').all(workspaceId) as Row[]) {
    run('UPDATE host_keys SET ended_at = ? WHERE id = ?', now(), k.id);
    run('DELETE FROM host_uploads WHERE key_id = ?', k.id);
    run('DELETE FROM host_upload_parts WHERE key_id = ?', k.id);
    rmSync(stageDir(k.id), { recursive: true, force: true });
  }
}

/** A transfer of `bytes` took `ms`: the link is at least that fast (big transfers only; never lowers the figure). */
export function noteThroughput(hostId: string, bytes: number, ms: number) {
  if (bytes < 8 << 20 || ms <= 0) return;
  run('UPDATE hosts SET link_bps = MAX(COALESCE(link_bps, 0), ?), link_at = COALESCE(link_at, ?) WHERE id = ?', Math.floor((bytes * 1000) / ms), now(), hostId);
}

// ---------- the address ----------

const VIRTUAL = /^(lo|wg|tun|tap|docker|br-|veth|virbr|tailscale|zt|utun)/;
/** This machine's address on the local network: the first private IPv4 of a real interface. */
export function lanAddress(): string | null {
  const ifs = networkInterfaces();
  const cands: string[] = [];
  for (const [name, list] of Object.entries(ifs)) {
    if (VIRTUAL.test(name)) continue;
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) cands.push(a.address);
  }
  const priv = cands.find((a) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a));
  return priv ?? cands[0] ?? null;
}
/** The default address hosts reach Helm at: the LAN address and Helm's port. */
export function defaultHelmUrl(): string {
  return `http://${lanAddress() ?? 'localhost'}:${config.port}`;
}
/** Why a Helm address cannot be used, or null. Plain characters only: it is written into scripts. */
export function helmUrlError(u: string): string | null {
  if (!u) return null;
  return /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._~-]+)*\/?$/.test(u) ? null : 'The Helm address is http:// or https://, a host name or address, an optional port and path (e.g. http://192.168.1.10:8080).';
}
export const helmUrlFor = (host: Row) => String(host.helm_url || defaultHelmUrl()).replace(/\/+$/, '');
