import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';

/**
 * Revalidation for the web app's device cache (web/src/cache.ts): every GET answer in JSON carries an ETag (a hash of
 * the body), and a request whose If-None-Match names it gets 304 with no body. The page it has cached is current, so
 * nothing crosses the network but headers. Registered before compression, so the tag is of the JSON itself. API JSON
 * is `private, no-cache`: a browser may keep it but must ask before using it.
 */
export function registerEtags(app: FastifyInstance) {
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.method !== 'GET' || reply.statusCode !== 200 || !req.url.startsWith('/api/')) return payload;
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload;
    if (!String(reply.getHeader('content-type') ?? '').includes('json')) return payload;
    const tag = `"${createHash('sha1').update(payload).digest('base64url').slice(0, 22)}"`;
    reply.header('etag', tag);
    reply.header('cache-control', 'private, no-cache');
    if (matches(String(req.headers['if-none-match'] ?? ''), tag)) {
      reply.code(304);
      reply.removeHeader('content-type');
      reply.removeHeader('content-length');
      return '';
    }
    return payload;
  });
}

/** If-None-Match is a list of tags, maybe weak (W/), or *. */
export function matches(header: string, tag: string): boolean {
  if (!header) return false;
  return header.split(',').some((t) => {
    const x = t.trim().replace(/^W\//, '');
    return x === '*' || x === tag;
  });
}

/** Files under /artifacts/ that never change: a preview's own (pv_<id>.ext, pv_<id>-before.png ...). */
export const immutableArtifact = (path: string) => /^pv_[0-9a-z]+[^/]*$/.test(path.split(/[\\/]/).pop() ?? '');
