import { SCRATCH } from './testenv.ts';
// GPT media tools (mediatools.ts) against a stand-in Codex binary: inspect_media answers about a screenshot and a short
// video (sent as frames ffmpeg takes, evenly spaced or at given times), make_image writes the generated image where the
// agent says, both logged as GPT usage of the agent's task and counted apart from Claude's in its telemetry; without a
// sign-in neither tool is offered and a call says why. `node --test server/mediatools.test.ts`.
import { after, test } from 'node:test';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ARGS = join(SCRATCH, 'codex-media-args.jsonl');
const standin = join(SCRATCH, 'codex-media-standin.mjs');
// Answers with what it was given: the number of images and whether each exists. CODEX_FAKE=image also draws a real PNG
// into generated_images/<thread>, as Codex's image generation does.
writeFileSync(
  standin,
  `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
const home = process.env.CODEX_HOME;
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const stdin = readFileSync(0, 'utf8');
const images = args.flatMap((a, i) => (a === '--image' || a === '-i' ? [args[i + 1]] : []));
appendFileSync(${JSON.stringify(ARGS)}, JSON.stringify({ args, stdin, images, exist: images.map((p) => existsSync(p)) }) + '\\n');
out({ type: 'thread.started', thread_id: 'th-media' });
if (process.env.CODEX_FAKE === 'image') {
  mkdirSync(home + '/generated_images/th-media', { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=teal:s=64x48', '-frames:v', '1', home + '/generated_images/th-media/ig_1.png']);
}
out({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'Saw ' + images.length + ' images.' } });
out({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0 } });
`,
);
chmodSync(standin, 0o755);
process.env.HELM_CODEX_PATH = standin;

const db = await import('./db.ts');
const { CODEX_HOME } = await import('./codex.ts');
const structure = await import('./structure.ts');
const runtime = await import('./runtime.ts');
const tasks = await import('./tasks.ts');
const { mediaTools, frameTimes, NOT_SIGNED_IN } = await import('./mediatools.ts');
const { makeHelmServer } = await import('./tools.ts');
const { computeTaskTime } = await import('./tasktime.ts');

const USER = { author: 'user', name: 'You' } as any;
function setup() {
  const id = db.newId('pr');
  // Outside HELM_DATA (the scratch data folder): agents' files may not be there.
  const path = mkdtempSync(join(tmpdir(), 'helm-media-proj-'));
  after(() => rmSync(path, { recursive: true, force: true }));
  const s = structure.defaultStructure();
  db.run('INSERT INTO projects (id, name, path, phase, autonomy, structure, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, 'media', path, 'Build', 'full', JSON.stringify(s), db.now(), db.now());
  const project = db.get('SELECT * FROM projects WHERE id = ?', id)!;
  const director = runtime.rootAgent(project);
  const builder = runtime.createAgent(project, director, s.roles.find((r) => r.id === 'builder')!, 'Builder M', 'Judge the render.');
  const t = tasks.createTask(id, { title: 'Judge the render', state: 'active', origin: 'director', description: 'Look.\n\n## Done when\n1. Looked.', driver_agent_id: builder.id } as any, USER);
  db.run('UPDATE agents SET task_id = ? WHERE id = ?', t.id, builder.id);
  return { project, builder, t, path };
}
const ffmpeg = (...a: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a]);
const signIn = () => (mkdirSync(CODEX_HOME, { recursive: true }), writeFileSync(join(CODEX_HOME, 'auth.json'), '{"tokens":{}}'));
const signOut = () => rmSync(join(CODEX_HOME, 'auth.json'), { force: true });
const calls = () => (existsSync(ARGS) ? readFileSync(ARGS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const handler = (agentId: string, name: string) => (mediaTools(agentId).find((t: any) => t.name === name) as any).handler;
const text = (r: any) => r.content.map((c: any) => c.text).join('');
function registered(agentId: string) {
  const server = makeHelmServer(agentId, { send: async () => {}, close: async () => {}, markComplete: () => {} } as any) as any;
  return Object.entries(server.instance._registeredTools ?? {}).map(([name, t]: [string, any]) => ({ name, load: t._meta?.['anthropic/alwaysLoad'] }));
}

test('frames: evenly spaced in the middle of each slice, or at the times given inside the video', () => {
  assert.deepEqual(frameTimes(6, 3), [1, 3, 5]);
  assert.deepEqual(frameTimes(2, 1), [1]);
  assert.deepEqual(frameTimes(2, 4, [1.5, 0.2, 9, 0.2]), [0.2, 1.5]);
  assert.equal(frameTimes(10, 50).length, 12);
});

test('signed out: neither tool is offered, and a call says why in one line without starting Codex', async () => {
  signOut();
  const { builder, path } = setup();
  const tools = registered(builder.id);
  assert.ok(tools.length > 10);
  assert.ok(!tools.some((t) => t.name === 'inspect_media' || t.name === 'make_image'));
  writeFileSync(join(path, 'a.png'), 'x');
  const before = calls().length;
  for (const [name, args] of [['inspect_media', { paths: ['a.png'], question: 'ok?' }], ['make_image', { prompt: 'a cat', path: 'cat.png' }]] as const) {
    const r = await handler(builder.id, name)(args, {});
    assert.equal(r.isError, true);
    assert.equal(text(r), NOT_SIGNED_IN);
    assert.ok(!text(r).includes('\n'));
  }
  assert.equal(calls().length, before);
});

test('signed in: both tools are offered, always deferred behind tool search', () => {
  signIn();
  const { builder, project } = setup();
  const tools = registered(builder.id);
  for (const n of ['inspect_media', 'make_image']) assert.equal(tools.find((t) => t.name === n)?.load, false, `${n} deferred`);
  // The director's server too, and its other tools keep their load choice.
  const director = runtime.rootAgent(project);
  const dt = registered(director.id);
  assert.equal(dt.find((t) => t.name === 'inspect_media')?.load, false);
  assert.equal(dt.find((t) => t.name === 'list_tasks')?.load, true);
});

test('inspect_media: a screenshot and a short video, the video as frames; logged as GPT usage of the task', async () => {
  signIn();
  const { builder, t, path } = setup();
  ffmpeg('-f', 'lavfi', '-i', 'testsrc=s=320x200', '-frames:v', '1', join(path, 'shot.png'));
  ffmpeg('-f', 'lavfi', '-i', 'testsrc=duration=2:s=160x120:rate=10', '-pix_fmt', 'yuv420p', join(path, 'clip.mp4'));
  const r = await handler(builder.id, 'inspect_media')({ paths: ['shot.png', join(path, 'clip.mp4')], question: 'Does the clip move?', frames: 4 }, {});
  assert.notEqual(r.isError, true, text(r));
  assert.match(text(r), /^Saw 5 images\./);
  const c = calls().at(-1);
  assert.equal(c.images.length, 5);
  assert.ok(c.exist.every(Boolean), 'every image existed while Codex ran');
  assert.ok(c.images[0].endsWith('shot.png'));
  assert.match(c.stdin, /clip\.mp4: a video of 2\.\d+ s, sent as images 2 to 5, frames at 0\.25 s, 0\.75 s, 1\.25 s, 1\.75 s/);
  assert.match(c.stdin, /Question: Does the clip move\?/);
  assert.ok(c.images.slice(1).every((p: string) => !existsSync(p)), 'frames removed after the call');
  // At given times instead.
  await handler(builder.id, 'inspect_media')({ paths: ['clip.mp4'], question: 'What is at 1 s?', at: [1] }, {});
  assert.match(calls().at(-1).stdin, /sent as images 1 to 1, frames at 1 s/);
  const rows = db.all("SELECT * FROM gpt_calls WHERE subject_id = ? AND kind = 'inspect_media'", t.id);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].project_id, builder.project_id);
});

test('inspect_media refuses files outside what an agent may use, Helm data included', async () => {
  signIn();
  const { builder } = setup();
  writeFileSync(join(CODEX_HOME, 'auth-copy.png'), 'x');
  const r = await handler(builder.id, 'inspect_media')({ paths: [join(CODEX_HOME, 'auth-copy.png')], question: '?' }, {});
  assert.equal(r.isError, true);
  assert.match(text(r), /outside what can be attached/);
});

test('make_image: writes the generated image to the path given, converts by extension, refuses Helm data', async () => {
  signIn();
  const { builder, t, path } = setup();
  ffmpeg('-f', 'lavfi', '-i', 'color=c=red:s=32x32', '-frames:v', '1', join(path, 'ref.png'));
  process.env.CODEX_FAKE = 'image';
  try {
    const r = await handler(builder.id, 'make_image')({ prompt: 'A teal tile', path: 'out/tile.png', references: ['ref.png'], size: '1536x1024' }, {}).catch((e: Error) => ({ content: [{ text: e.message }], isError: true }));
    // The folder must exist first.
    assert.equal(r.isError, true);
    assert.match(text(r), /does not exist/);
    mkdirSync(join(path, 'out'));
    const ok = await handler(builder.id, 'make_image')({ prompt: 'A teal tile', path: 'out/tile.png', references: ['ref.png'], size: '1536x1024' }, {});
    assert.notEqual(ok.isError, true, text(ok));
    assert.match(text(ok), /Wrote .*out\/tile\.png, 64x48/);
    assert.ok(readFileSync(join(path, 'out', 'tile.png')).subarray(1, 4).equals(Buffer.from('PNG')));
    const c = calls().at(-1);
    assert.equal(c.images.length, 1);
    assert.match(c.stdin, /Size: 1536x1024 pixels\.\nUse the 1 attached image as reference\.\n\nA teal tile/);
    const jpg = await handler(builder.id, 'make_image')({ prompt: 'Again', path: join(path, 'out', 'tile.jpg') }, {});
    assert.notEqual(jpg.isError, true, text(jpg));
    assert.equal(readFileSync(join(path, 'out', 'tile.jpg'))[0], 0xff);
    const bad = await handler(builder.id, 'make_image')({ prompt: 'x', path: join(CODEX_HOME, 'x.png') }, {});
    assert.match(text(bad), /inside Helm's data folder/);
  } finally {
    delete process.env.CODEX_FAKE;
  }
  // GPT usage of the task, apart from Claude's: the task's time breakdown and its telemetry row.
  const x = computeTaskTime(db.get('SELECT * FROM tasks WHERE id = ?', t.id)!);
  assert.deepEqual(x.model.gpt, { calls: 2, tokens: 2100 });
  const { gptTaskUsage } = await import('./codex.ts');
  assert.deepEqual(gptTaskUsage(t.id), { calls: 2, tokens: 2100 });
  const { recordTaskTelemetry } = await import('./telemetry.ts');
  db.run("UPDATE tasks SET state = 'done' WHERE id = ?", t.id);
  recordTaskTelemetry(t.id);
  const row = db.get('SELECT gpt_calls, gpt_tokens, tokens FROM task_telemetry WHERE task_id = ?', t.id)!;
  assert.equal(row.gpt_calls, 2);
  assert.equal(row.gpt_tokens, 2100);
});

test('the builder prompt names the media tools only while signed in', async () => {
  const { MEDIA_LINE, mediaLines } = await import('./builderprompt.ts');
  signIn();
  assert.deepEqual(mediaLines(), [MEDIA_LINE]);
  assert.match(MEDIA_LINE, /inspect_media.*judge a visual result or compare renders.*make_image for mockups or art/);
  signOut();
  assert.deepEqual(mediaLines(), []);
});
