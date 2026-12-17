import type { FastifyInstance } from 'fastify';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

/** JSON answers smaller than this go as they are: compressing them saves less than it costs. */
const MIN_BYTES = 1024;

/**
 * API answers in JSON are compressed when the browser accepts it (brotli, else gzip): a project's state or a long
 * thread is mostly repeated keys and text, and shrinks five to ten times, which is most of a phone's wait on a slow
 * network. Fast settings (brotli quality 4, gzip 5): a few ms for a large answer. The live stream and files are left
 * alone (they are not strings here).
 */
export function registerCompression(app: FastifyInstance) {
  app.addHook('onSend', async (req, reply, payload) => {
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload;
    if (!req.url.startsWith('/api/') || reply.getHeader('content-encoding')) return payload;
    if (!String(reply.getHeader('content-type') ?? '').includes('json')) return payload;
    const size = Buffer.byteLength(payload);
    if (size < MIN_BYTES) return payload;
    const accept = String(req.headers['accept-encoding'] ?? '');
    let body: Buffer;
    let encoding: string;
    if (/\bbr\b/.test(accept)) {
      body = brotliCompressSync(payload, { params: { [constants.BROTLI_PARAM_QUALITY]: 4, [constants.BROTLI_PARAM_SIZE_HINT]: size } });
      encoding = 'br';
    } else if (/\bgzip\b/.test(accept)) {
      body = gzipSync(payload, { level: 5 });
      encoding = 'gzip';
    } else return payload;
    reply.header('content-encoding', encoding);
    reply.header('vary', 'accept-encoding');
    reply.removeHeader('content-length');
    return body;
  });
}
