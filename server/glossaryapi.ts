import type { FastifyInstance, FastifyReply } from 'fastify';
import { getProject } from './store.ts';
import { USER_WHO, createTerm, getTerm, listTerms, mergeTerms, removeTerm, termDetail, updateTerm } from './glossary.ts';
import type { Result, TermInput } from './glossary.ts';

/** The Glossary page and the term card (web/src/glossary.tsx). The user's writes are recorded as "You". */

function bad(reply: FastifyReply, message: string, code = 400) {
  return reply.code(code).send({ error: message });
}
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
function input(b: Record<string, any>): TermInput {
  return { name: str(b.name), meaning: str(b.meaning), acronym: str(b.acronym), aliases: strs(b.aliases), links: strs(b.links), proposed: typeof b.proposed === 'boolean' ? b.proposed : undefined };
}
const answer = (reply: FastifyReply, r: Result) => ('error' in r ? bad(reply, r.error) : { term: r.term });

export function registerGlossaryApi(app: FastifyInstance) {
  app.get('/api/projects/:id/terms', async (req, reply) => {
    const project = getProject((req.params as any).id);
    if (!project) return bad(reply, 'No such project', 404);
    return { terms: listTerms(project.id) };
  });

  app.post('/api/projects/:id/terms', async (req, reply) => {
    const project = getProject((req.params as any).id);
    if (!project) return bad(reply, 'No such project', 404);
    return answer(reply, createTerm(project.id, input((req.body ?? {}) as Record<string, any>), USER_WHO));
  });

  /** One term with its history (the card). A merged term's old id gives the term it went into. */
  app.get('/api/terms/:id', async (req, reply) => {
    const t = termDetail((req.params as any).id);
    return t ? { term: t } : bad(reply, 'No such term', 404);
  });

  app.patch('/api/terms/:id', async (req, reply) => {
    const t = getTerm((req.params as any).id);
    if (!t) return bad(reply, 'No such term', 404);
    return answer(reply, updateTerm(t.id, input((req.body ?? {}) as Record<string, any>), USER_WHO));
  });

  /** { from: id }: that term is merged into this one. */
  app.post('/api/terms/:id/merge', async (req, reply) => {
    const t = getTerm((req.params as any).id);
    const from = str(((req.body ?? {}) as Record<string, any>).from);
    if (!t || !from) return bad(reply, 'Name both terms', 400);
    return answer(reply, mergeTerms(t.id, from, USER_WHO));
  });

  app.delete('/api/terms/:id', async (req, reply) => {
    const t = getTerm((req.params as any).id);
    if (!t) return bad(reply, 'No such term', 404);
    return answer(reply, removeTerm(t.id, USER_WHO));
  });
}
