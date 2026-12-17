import type { FastifyInstance, FastifyReply } from 'fastify';
import { get } from './db.ts';
import { listRecurring, recurringView, setRecurring } from './recurring.ts';

function bad(reply: FastifyReply, message: string, code = 400) {
  return reply.code(code).send({ error: message });
}

/** Work's Recurring list (recurring.ts): the list, and the user's pause, resume and remove. */
export function registerRecurringApi(app: FastifyInstance) {
  app.get('/api/projects/:id/recurring', async (req) => ({ recurring: listRecurring((req.params as any).id) }));
  app.post('/api/projects/:id/recurring/:rid', async (req, reply) => {
    const { id, rid } = req.params as any;
    if (get('SELECT project_id FROM recurring WHERE id = ?', rid)?.project_id !== id) return bad(reply, 'No such recurring task', 404);
    const b = (req.body ?? {}) as { state?: string; remove?: boolean };
    if (!b.remove && b.state !== 'active' && b.state !== 'paused') return bad(reply, 'Give state (active or paused) or remove.');
    const res = setRecurring(id, b.remove ? { id: rid, remove: true } : { id: rid, state: b.state as 'active' | 'paused' }, 'You');
    if ('error' in res) return bad(reply, res.error);
    return { recurring: res.recurring ? recurringView(res.recurring) : null };
  });
}
