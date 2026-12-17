import type { FastifyInstance, FastifyReply } from 'fastify';
import { getProject, touchProject } from './store.ts';
import { clearPins, createArrow, deleteArrow, getArrow, mapView, setPin, setSince } from './map.ts';

function bad(reply: FastifyReply, message: string, code = 400) {
  return reply.code(code).send({ error: message });
}

/** The Project map, the Timeline page's Map view (map.ts): its view, pins, Auto-arrange, arrows and the since-filter. */
export function registerMapApi(app: FastifyInstance) {
  app.get('/api/projects/:id/map', async (req, reply) => {
    const project = getProject((req.params as any).id);
    if (!project) return bad(reply, 'No such project', 404);
    return mapView(project.id);
  });

  /** Pin an entry or a tile where it was dropped: { x, y }. */
  app.put('/api/projects/:id/map/pins/:item', async (req, reply) => {
    const project = getProject((req.params as any).id);
    if (!project) return bad(reply, 'No such project', 404);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const res = setPin(project.id, String((req.params as any).item), b.x, b.y);
    if ('error' in res) return bad(reply, res.error);
    touchProject(project.id);
    return res;
  });

  /** Auto-arrange: clear every pin. */
  app.delete('/api/projects/:id/map/pins', async (req, reply) => {
    const project = getProject((req.params as any).id);
    if (!project) return bad(reply, 'No such project', 404);
    const cleared = clearPins(project.id);
    touchProject(project.id);
    return { cleared };
  });

  app.put('/api/projects/:id/map/prefs', async (req, reply) => {
    const project = getProject((req.params as any).id);
    if (!project) return bad(reply, 'No such project', 404);
    const res = setSince(project.id, ((req.body ?? {}) as Record<string, unknown>).since);
    if (typeof res !== 'string') return bad(reply, res.error);
    touchProject(project.id);
    return { since: res };
  });

  /** An arrow between two items on the canvas: { from, to } (ids of cards, frames, entries or tasks). */
  app.post('/api/projects/:id/map/arrows', async (req, reply) => {
    const project = getProject((req.params as any).id);
    if (!project) return bad(reply, 'No such project', 404);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const a = createArrow(project.id, b.from, b.to);
    if ('error' in a) return bad(reply, a.error);
    touchProject(project.id);
    return { id: a.id, from: a.from_id, to: a.to_id };
  });

  app.delete('/api/map/arrows/:aid', async (req, reply) => {
    const a = getArrow((req.params as any).aid);
    if (!a) return bad(reply, 'No such arrow', 404);
    deleteArrow(a.id);
    touchProject(a.project_id);
    return { ok: true };
  });
}
