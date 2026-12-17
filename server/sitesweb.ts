import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { DATA_DIR } from './config.ts';
import { NAME, siteVersion, versionDir } from './sites.ts';

/**
 * Serving hosted sites (sites.ts) in the web service. Site code is agent-written and runs on Helm's own origin, so:
 *
 * - Every site response carries `Content-Security-Policy: sandbox …` without allow-same-origin, and the preview's
 *   iframe has the same sandbox. The page then runs in an opaque origin: a request it makes to /api is cross-origin.
 *   The session cookie is SameSite=Lax (not sent on its cross-site subrequests), the local-network and proxy sign-in
 *   checks refuse `Origin: null` and `Sec-Fetch-Site: cross-site` (lan.ts check 4), and /api sends no CORS headers,
 *   so site code can neither act as the user nor read a response. allow-same-origin would undo all of that (the page
 *   could script Helm's own window), so it is never given.
 * - That same opaque origin means a site's own files cannot be fetched with the user's sign-in either. So the signed-in
 *   address, GET /sites/<project>/<name>/[<version>/]<path>, is behind the auth guard (api.ts) and answers with a
 *   redirect to /site-files/<key>/<project>/<name>/<version>/<path>, where key = expiry + HMAC of the version and the
 *   expiry under a secret kept in HELM_DATA. The key opens that one version, read-only, until it expires (KEY_HOURS,
 *   bucketed so the address stays the same for hours and caches); the page's relative links stay under it.
 *   /site-files/ is outside the guard (like /dl/), with CORS open so module scripts and fetch() work from the opaque
 *   origin, and no Referer leaves a site page. nix/module.nix gives it a location without the sign-in gate.
 */

export const KEY_HOURS = 12;
const BUCKET_MS = 6 * 3600_000;
export const SANDBOX = 'allow-scripts allow-forms allow-popups allow-modals allow-pointer-lock allow-downloads allow-orientation-lock';
export const SITE_CSP = `sandbox ${SANDBOX}; frame-ancestors 'self'`;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.ktx2': 'image/ktx2',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.pdf': 'application/pdf',
};
export const siteType = (path: string) => TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream';

let secret: Buffer | null = null;
/** The key secret, made once and kept in HELM_DATA (only the web service reads it). */
function keySecret(): Buffer {
  if (secret) return secret;
  const file = join(DATA_DIR, 'site-key');
  try {
    secret = readFileSync(file);
    if (secret.length >= 32) return secret;
  } catch {}
  secret = randomBytes(32);
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}
const mac = (exp: number, site: string) => createHmac('sha256', keySecret()).update(`${exp}:${site}`).digest('base64url').slice(0, 32);

/** A key for one version, valid at least KEY_HOURS - 6 and at most KEY_HOURS from `at`. */
export function siteKey(projectId: string, name: string, version: number, at = Date.now()): string {
  const exp = Math.ceil(at / BUCKET_MS) * BUCKET_MS + (KEY_HOURS * 3600_000 - BUCKET_MS);
  return `${exp.toString(36)}.${mac(exp, `${projectId}/${name}/${version}`)}`;
}
export function keyOk(key: string, projectId: string, name: string, version: number, at = Date.now()): boolean {
  const m = /^([0-9a-z]{1,12})\.([A-Za-z0-9_-]{32})$/.exec(key);
  if (!m) return false;
  const exp = parseInt(m[1], 36);
  if (!(exp > at)) return false;
  const want = Buffer.from(mac(exp, `${projectId}/${name}/${version}`));
  const given = Buffer.from(m[2]);
  return given.length === want.length && timingSafeEqual(given, want);
}

const PROJECT = /^[A-Za-z0-9_-]{1,40}$/;
const notFound = (reply: FastifyReply) => reply.code(404).header('cache-control', 'no-store').type('text/plain; charset=utf-8').send('Not found');

/** The path after a prefix, split: undefined for anything malformed (encoded slashes, dot segments, NUL). */
function parts(url: string, prefix: string): { segs: string[]; rest: string; query: string } | null {
  const q = url.indexOf('?');
  const path = q < 0 ? url : url.slice(0, q);
  const query = q < 0 ? '' : url.slice(q);
  if (!path.startsWith(prefix)) return null;
  const raw = path.slice(prefix.length);
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const segs = decoded.split('/');
  if (segs.some((s) => s === '..' || s === '.')) return null;
  return { segs, rest: raw, query };
}

export function registerSites(app: FastifyInstance) {
  // Signed in (api.ts guards /sites/): the latest or a named version, redirected to its keyed address.
  const open = async (req: FastifyRequest, reply: FastifyReply) => {
    const p = parts(req.url, '/sites/');
    if (!p) return notFound(reply);
    const [projectId, name, third, ...more] = p.segs;
    if (!projectId || !PROJECT.test(projectId) || !name || !NAME.test(name)) return notFound(reply);
    const numbered = third !== undefined && /^[1-9][0-9]{0,8}$/.test(third);
    const v = siteVersion(projectId, name, numbered ? Number(third) : null);
    if (!v) return notFound(reply);
    if (v.removed_at) return reply.code(410).header('cache-control', 'no-store').type('text/plain; charset=utf-8').send(`Version ${v.version} of ${name} was removed (only the last versions are kept).`);
    const tail = numbered ? more : third === undefined ? [] : [third, ...more];
    const path = tail.map(encodeURIComponent).join('/');
    return reply
      .code(302)
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .redirect(`/site-files/${siteKey(projectId, name, Number(v.version))}/${projectId}/${name}/${v.version}/${path}${p.query}`);
  };
  app.get('/sites/*', open);

  // The files, by key (outside the guard).
  app.get('/site-files/*', async (req, reply) => {
    const p = parts(req.url, '/site-files/');
    if (!p) return notFound(reply);
    const [key, projectId, name, version, ...tail] = p.segs;
    if (!key || !projectId || !PROJECT.test(projectId) || !name || !NAME.test(name) || !/^[1-9][0-9]{0,8}$/.test(version ?? '')) return notFound(reply);
    if (!keyOk(key, projectId, name, Number(version))) return notFound(reply);
    const v = siteVersion(projectId, name, Number(version));
    if (!v || v.removed_at) return notFound(reply);
    const root = versionDir(projectId, name, Number(version));
    let rel = normalize(tail.join('/'));
    if (rel === '.' || rel === '' || tail[tail.length - 1] === '') rel = join(rel === '.' ? '' : rel, 'index.html');
    let file = join(root, rel);
    let st;
    try {
      file = realpathSync(file);
      if (!file.startsWith(realpathSync(root) + sep)) return notFound(reply);
      st = statSync(file);
    } catch {
      return notFound(reply);
    }
    if (st.isDirectory()) {
      // A folder without its slash: relative links inside it need the slash.
      const q = req.url.indexOf('?');
      return reply.code(301).header('cache-control', 'no-store').redirect(`${q < 0 ? req.url : req.url.slice(0, q)}/${q < 0 ? '' : req.url.slice(q)}`);
    }
    if (!st.isFile()) return notFound(reply);
    reply
      .header('content-security-policy', SITE_CSP)
      .header('access-control-allow-origin', '*')
      .header('referrer-policy', 'no-referrer')
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, max-age=3600')
      .header('content-length', String(st.size))
      .type(siteType(file));
    if (req.method === 'HEAD') return reply.send();
    return reply.send(createReadStream(file));
  });
}
