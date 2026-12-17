import { SCRATCH } from './testenv.ts';
// A published site's Send (sitesubmit.ts): after the user confirms on Helm's page, the files uploaded as pending
// attachments and the text land as the user's message on the site's task (or the project's conversation), within
// the limits. `node --test server/sitesubmit.test.ts`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

const db = await import('./db.ts');
const { config } = await import('./config.ts');
const { registerApi } = await import('./api.ts');
const agents = await import('./agents.ts');
const { addPreview } = await import('./store.ts');
const structure = await import('./structure.ts');
const { SUBMIT_LIMITS, submitRefusal } = await import('./sitesubmit.ts');

const sent: { to: string; text: string; files: any[] }[] = [];
agents.bindAgentOps('test', {
  send: async (to: string, text: string, _from: unknown, files?: any[]) => {
    sent.push({ to, text, files: files ?? [] });
  },
  close: async () => {},
  interrupt: async () => {},
  restartForProjects: () => {},
  resolvePermission: () => {},
  liveAgentIds: () => new Set(),
} as any);

const app = Fastify();
registerApi(app);
await app.ready();
const login = await app.inject({ method: 'POST', url: '/api/login', payload: { token: config.token } });
const cookie = String(login.headers['set-cookie']).split(';')[0];

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');

function setup(withTask: boolean) {
  const pid = db.newId('pr');
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', pid, 'Game', SCRATCH, 'Build', 'auto', JSON.stringify(structure.defaultStructure()), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', pid)!;
  const taskId = withTask ? db.newId('task') : null;
  if (taskId) db.run("INSERT INTO tasks (id, project_id, kind, title, state, created_at, updated_at) VALUES (?,?,'task',?,'active',?,?)", taskId, pid, 'Review the level', db.now(), db.now());
  const pv = addPreview(project, null, { kind: 'site', key: 'site:review', title: 'Site: review', caption: '', content: JSON.stringify({ url: `/sites/${pid}/review/2/`, name: 'review', version: 2 }), task_id: taskId });
  assert.ok(!('error' in pv));
  return { pid, taskId, previewId: pv.id };
}

async function upload(pid: string, name: string, bytes: Buffer, type: string): Promise<string> {
  const boundary = '----helmtest';
  const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const r = await app.inject({ method: 'POST', url: `/api/projects/${pid}/attachments`, payload, headers: { cookie, 'content-type': `multipart/form-data; boundary=${boundary}` } });
  assert.equal(r.statusCode, 200, r.body);
  return r.json().attachments[0].id;
}

const submit = (previewId: string, body: unknown, headers: Record<string, string> = { cookie }) => app.inject({ method: 'POST', url: `/api/previews/${previewId}/site-submit`, payload: body as any, headers });

test("a confirmed Send lands as the user's message with its files on the site's task, and reaches the director", async () => {
  const { pid, taskId, previewId } = setup(true);
  const a = await upload(pid, 'shot.png', PNG, 'image/png');
  const b = await upload(pid, 'notes.json', Buffer.from('{"marks":[1,2]}'), 'application/json');
  sent.length = 0;
  const r = await submit(previewId, { title: 'Level 3 review', text: 'The jump is too short.\nSee the shot.', attachments: [a, b] });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().to, taskId);
  const msg = db.get("SELECT * FROM task_messages WHERE task_id = ? AND author = 'user' ORDER BY id DESC LIMIT 1", taskId)!;
  assert.match(msg.body, /published site "review" \(version 2\)/);
  assert.match(msg.body, /\*\*Level 3 review\*\*/);
  assert.match(msg.body, /The jump is too short/);
  const files = db.all("SELECT * FROM attachments WHERE owner_kind = 'message' AND owner_id = ?", String(msg.id));
  assert.deepEqual(files.map((f) => f.name).sort(), ['notes.json', 'shot.png']);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, new RegExp(`<task-message task="${taskId}"`));
  assert.equal(sent[0].files.length, 2);
});

test("a site with no task sends to the project's conversation", async () => {
  const { pid, previewId } = setup(false);
  sent.length = 0;
  const r = await submit(previewId, { title: 'Notes', text: 'Looks good' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().to, 'chat');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, agents.rootAgent(db.get('SELECT * FROM projects WHERE id = ?', pid)!).id);
  assert.match(sent[0].text, /Looks good/);
});

test('limits: file count, total size, ordinary types only; signed out and non-site previews refused', async () => {
  const { pid, previewId } = setup(true);
  const row = (o: Record<string, unknown>) => ({ name: 'f', kind: 'image', mime: 'image/png', size: 10, ...o }) as any;
  assert.equal(submitRefusal(Array.from({ length: SUBMIT_LIMITS.files }, () => row({}))), null);
  assert.match(submitRefusal(Array.from({ length: SUBMIT_LIMITS.files + 1 }, () => row({})))!, /At most 20 files/);
  assert.match(submitRefusal([row({ size: SUBMIT_LIMITS.bytes }), row({ size: 1 })])!, /25 MB/);
  assert.equal(submitRefusal([row({ kind: 'file', mime: 'application/zip' })]), null);
  assert.match(submitRefusal([row({ name: 'x.bin', kind: 'file', mime: 'application/octet-stream' })])!, /x\.bin is not an ordinary file/);

  // Over the wire: an HTML file is refused and stays pending; nothing is posted.
  const html = await upload(pid, 'page.html', Buffer.from('<!doctype html><script>alert(1)</script>'), 'text/html');
  sent.length = 0;
  const r = await submit(previewId, { text: 'x', attachments: [html] });
  assert.equal(r.statusCode, 413, r.body);
  assert.match(r.json().error, /not an ordinary file/);
  assert.equal(sent.length, 0);
  assert.equal(db.get('SELECT owner_kind FROM attachments WHERE id = ?', html)!.owner_kind, 'pending');

  assert.equal((await submit(previewId, { text: 'x' }, {})).statusCode, 401);
  assert.equal((await submit(previewId, {})).statusCode, 400);
  assert.equal((await submit(previewId, { text: 'x'.repeat(SUBMIT_LIMITS.text + 1) })).statusCode, 400);
  const other = addPreview(db.get('SELECT * FROM projects WHERE id = ?', pid)!, null, { kind: 'markdown', title: 'Notes', caption: '', content: '# hi' });
  assert.ok(!('error' in other));
  assert.equal((await submit(other.id, { text: 'x' })).statusCode, 404);
});
