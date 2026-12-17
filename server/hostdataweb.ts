import { createReadStream, createWriteStream, existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { get, now, run } from './db.ts';
import { checkKey, hostDataDir, stageDir } from './hostdata.ts';

/**
 * The web service's end of host transfers (hostdata.ts): outside the auth guard (api.ts), like /dl/ and /site-files/,
 * because the hosts that call it have no session: the per-job key in the URL is the credential. Anything without a
 * live key, or asking for something its job did not declare, is a plain 404. Sockets are marked DSCP CS1 (lower
 * effort), so the network favours everything else on it.
 *
 * - GET/HEAD /hostdata/<key>/bundle   the job's code bundle; one byte range (curl -C - resumes).
 * - GET /hostdata/<key>/lfs/<oid>     one of the job's Git LFS objects (the bundle carries only their pointers).
 * - GET /hostdata/<key>/probe?mb=n    n MB of zeros (at most 16): reachability, and the link speed curl measures.
 * - PUT /hostdata/<key>/out/<path>?offset=n   one chunk of a declared output, written at its offset.
 */

const CS1 = 0x20;
const notFound = (reply: FastifyReply) => reply.code(404).header('cache-control', 'no-store').type('text/plain; charset=utf-8').send('Not found');
const lowPriority = (req: FastifyRequest) => {
  try {
    (req.raw.socket as any).setTypeOfService?.(CS1);
  } catch {}
};

/** A key's LFS ids, parsed once per key. */
const lfsSets = new Map<string, Set<string>>();
function lfsSet(k: Record<string, any>): Set<string> {
  let set = lfsSets.get(k.id);
  if (!set) {
    set = new Set(JSON.parse(String(k.lfs)) as string[]);
    if (lfsSets.size > 50) lfsSets.clear();
    lfsSets.set(k.id, set);
  }
  return set;
}

/** A file with one byte range at most (curl -C - resumes with it). */
async function serveFile(req: FastifyRequest, reply: FastifyReply, file: string) {
  lowPriority(req);
  const size = statSync(file).size;
  let start = 0;
  let end = size - 1;
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
  if (req.headers.range && !range) return reply.code(416).header('content-range', `bytes */${size}`).send();
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(Number(range[2]), size - 1);
    } else start = Math.max(0, size - Number(range[2]));
    if (start >= size || end < start) return reply.code(416).header('content-range', `bytes */${size}`).send();
    reply.code(206).header('content-range', `bytes ${start}-${end}/${size}`);
  }
  reply.header('accept-ranges', 'bytes').header('content-length', String(end - start + 1)).header('cache-control', 'no-store').type('application/octet-stream');
  if (req.method === 'HEAD' || size === 0) return reply.send();
  return reply.send(createReadStream(file, { start, end }));
}

export function registerHostData(app: FastifyInstance) {
  app.register(async (s) => {
    // Bodies are streamed to their staging file, never parsed or held in memory.
    s.removeAllContentTypeParsers();
    s.addContentTypeParser('*', (_req, payload, done) => done(null, payload));

    s.route({
      method: ['GET', 'HEAD'],
      url: '/hostdata/:key/bundle',
      handler: async (req, reply) => {
        const k = checkKey((req.params as any).key);
        const root = resolve(hostDataDir(), 'bundles');
        const file = k?.bundle ? resolve(String(k.bundle)) : '';
        if (!k || !file.startsWith(root + '/') || !existsSync(file)) return notFound(reply);
        return serveFile(req, reply, file);
      },
    });

    // The job's Git LFS objects: only the ids Helm listed for its commit, from the project's LFS store.
    s.get('/hostdata/:key/lfs/:oid', async (req, reply) => {
      const k = checkKey((req.params as any).key);
      const oid = String((req.params as any).oid ?? '');
      if (!k?.lfs_dir || !k.lfs || !/^[0-9a-f]{64}$/.test(oid) || !lfsSet(k).has(oid)) return notFound(reply);
      const file = join(String(k.lfs_dir), oid.slice(0, 2), oid.slice(2, 4), oid);
      if (!existsSync(file)) return notFound(reply);
      return serveFile(req, reply, file);
    });

    s.get('/hostdata/:key/probe', async (req, reply) => {
      if (!checkKey((req.params as any).key)) return notFound(reply);
      lowPriority(req);
      const mb = Math.max(0, Math.min(16, Math.floor(Number((req.query as any).mb ?? 0)) || 0));
      const block = Buffer.alloc(1 << 20);
      reply.header('content-length', String(mb << 20)).header('cache-control', 'no-store').type('application/octet-stream');
      if (!mb) return reply.send();
      return reply.send(Readable.from((function* () {
        for (let i = 0; i < mb; i++) yield block;
      })()));
    });

    s.put('/hostdata/:key/out/*', async (req, reply) => {
      const k = checkKey((req.params as any).key);
      if (!k) return notFound(reply);
      let path: string;
      try {
        path = decodeURIComponent(String((req.params as any)['*'] ?? ''));
      } catch {
        return notFound(reply);
      }
      const u = get('SELECT * FROM host_uploads WHERE key_id = ? AND path = ?', k.id, path);
      const file = u ? join(stageDir(k.id), String(u.n)) : '';
      if (!u || !existsSync(file)) return notFound(reply);
      lowPriority(req);
      const off = Number((req.query as any).offset ?? 0);
      const size = Number(u.size);
      const chunk = Number(u.chunk);
      if (!Number.isInteger(off) || off < 0 || off % chunk !== 0 || (off >= size && !(off === 0 && size === 0))) return reply.code(400).send('Bad offset');
      const len = Math.min(chunk, size - off);
      const given = req.headers['content-length'];
      if (given === undefined) return reply.code(411).send('Length required');
      if (Number(given) !== len) return reply.code(400).send(`This part is ${len} bytes`);
      let n = 0;
      const counter = new Transform({
        transform(c: Buffer, _e, cb) {
          n += c.length;
          cb(n > len ? new Error('too long') : null, c);
        },
      });
      try {
        await pipeline(req.body as NodeJS.ReadableStream, counter, createWriteStream(file, { flags: 'r+', start: off }));
      } catch {
        return reply.code(400).send('Upload broken off');
      }
      if (n !== len) return reply.code(400).send('Upload incomplete');
      run('INSERT OR REPLACE INTO host_upload_parts (key_id, n, off, at) VALUES (?,?,?,?)', k.id, u.n, off, now());
      return reply.code(204).send();
    });
  });
}
