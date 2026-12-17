// Weekly review counts: one week against the week before, on a copy of helm.db (read-only source, backup() into scratch).
//
//   node server/checks/weeklycounts.ts --db <helm.db or a backup> [--end 2026-12-16] [--tz-hours -8] --json counts.json
//
// Per week (local days ending --end): user messages to directors and Haiku's tags of them, requests and how they were
// brushed off, permission requests, median answer wait, director refused tool calls, finished tasks, time to ship and its
// queued / waiting-on-you shares, tasks per work hour, rework, and repeated errors (gate replies apart, answer known
// beforehand, in the brief, in search's top 2). Token figures come from server/checks/tokenwaste.ts with the same --end.
// Haiku's message tags cover chat only: corrections written as task messages or request answers are not tagged.
import '../testenv.ts';
import { SCRATCH } from '../testenv.ts';
import { DatabaseSync, backup } from 'node:sqlite';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';

const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const src = arg('--db');
if (!src) throw new Error('--db <helm.db, or a backup of it> is required');
const TZ = Number(arg('--tz-hours') ?? -8) * 3600_000;
const day = (t: number) => Math.floor((t - TZ) / 86400_000) * 86400_000 + TZ; // local midnight at or before t
const end = arg('--end') ? Date.parse(arg('--end')!) + 86400_000 - TZ : day(Date.now());
const W: Record<string, [number, number]> = { last: [end - 14 * 86400_000, end - 7 * 86400_000], this: [end - 7 * 86400_000, end] };
await backup(new DatabaseSync(src, { readOnly: true }), join(SCRATCH, 'helm.db'));
const D = await import('../db.ts');
const R = await import('../rework.ts');
const q = (s: string, ...a: unknown[]) => D.all(s, ...a) as any[];
const med = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; };
const roles = new Map(q('SELECT id, role_id FROM agents').map((r) => [r.id, String(r.role_id ?? '')]));
const pname = new Map(q('SELECT id, name FROM projects').map((r) => [r.id, r.name]));
const isDir = (id: string) => /director/i.test(roles.get(id) ?? '');
const out: Record<string, any> = {};
for (const [w, [a, b]] of Object.entries(W)) {
  const o: Record<string, any> = (out[w] = { from: new Date(a).toISOString(), to: new Date(b).toISOString() });
  // user messages to directors
  const inb=q("select agent_id,project_id,data from events where kind='inbound' and ts>=? and ts<?",a,b);
  const um=inb.filter(r=>{const x=JSON.parse(r.data);return x.from?.kind==='user'&&isDir(r.agent_id)});
  o.userMsgs=um.length;
  const byP: Record<string, number> = {};for(const r of um){const n=pname.get(r.project_id);byP[n]=(byP[n]||0)+1};o.userMsgsByProject=byP;
  // haiku tags
  o.tags=Object.fromEntries(q("select verdict,count(*) n from haiku_decisions where kind='message_tag' and created_at>=? and created_at<? group by 1",a,b).map(r=>[r.verdict,r.n]));
  const tp: Record<string, number> = {};for(const r of q("select project_id,verdict from haiku_decisions where kind='message_tag' and verdict!='none' and created_at>=? and created_at<?",a,b)){const n=pname.get(r.project_id);tp[n]=(tp[n]||0)+1};o.tagsByProject=tp;
  // requests
  const rq=q("select kind,status,answer,created_at,answered_at,agent_id from inbox where created_at>=? and created_at<?",a,b);
  const reqs=rq.filter(r=>r.kind==='question'||r.kind==='action');
  o.requests=reqs.length;
  o.dismissed=reqs.filter(r=>r.status==='dismissed').length;
  o.withdrawn=reqs.filter(r=>r.status==='withdrawn').length;
  o.cantNotNow=reqs.filter(r=>/can.?t|not yet|not now/i.test(String(r.answer??'').slice(0,40))).length;
  o.permission=rq.filter(r=>r.kind==='permission').length;
  o.medianWaitMin=Math.round((med(reqs.filter(r=>r.answered_at&&r.status==='answered').map(r=>r.answered_at-r.created_at)) ?? 0)/6e4);
  // tool results
  const tr=q("select agent_id,data from events where kind='tool_result' and ts>=? and ts<?",a,b);
  let dn=0,de=0,py=0,pyb=new Set<string>(),bb=new Set<string>();
  const errs: Record<string, number> = {};
  for(const r of tr){const x=JSON.parse(r.data);const err=!!(x.is_error||x.isError||x.error);const txt=String(x.content??x.text??x.output??JSON.stringify(x)).slice(0,3000);
    if(isDir(r.agent_id)){dn++;if(err){de++;const k=txt.replace(/\s+/g,' ').slice(0,70);errs[k]=(errs[k]||0)+1}}
    else{bb.add(r.agent_id);if(/python3?: command not found/.test(txt))pyb.add(r.agent_id)}}
  o.dirToolResults=dn;o.dirRefused=de;o.dirRefusedPct=+(de/dn*100).toFixed(1);o.dirTopErrors=Object.entries(errs).sort((x,y)=>y[1]-x[1]).slice(0,6);
  o.buildersPython=`${pyb.size} of ${bb.size}`;
  // tasks
  const tt=q("select * from task_telemetry where finished_at>=? and finished_at<?",a,b);
  const done=tt.filter(t=>t.state==='done');
  o.finished=done.length;
  o.shipMedianH=+((med(done.filter(t=>t.ship_ms!=null).map(t=>t.ship_ms)) ?? 0)/36e5).toFixed(1);
  const sh=done.filter(t=>t.ship_ms!=null&&t.wait_you_ms!=null);const s=(k: string)=>sh.reduce((n,t)=>n+Number(t[k]??0),0);
  o.queuedShare=Math.round(s('queued_ms')/s('ship_ms')*100);o.waitYouShare=Math.round(s('wait_you_ms')/s('ship_ms')*100);
  const wh=done.reduce((n,t)=>n+Number(t.work_ms??0),0)/36e5;o.workHours=+wh.toFixed(0);o.tasksPerWorkHour=+(done.length/wh).toFixed(2);
  const fp: Record<string, number> = {};for(const t of done){const n=pname.get(t.project_id);fp[n]=(fp[n]||0)+1};o.finishedByProject=fp;
  o.progressFlags=tt.reduce((n,t)=>n+Number(t.progress_flags??0),0);
  o.followups=tt.filter(t=>t.followup_task_id).length;
  o.baselineRuns=q("select count(*) n from baseline_runs where started_at>=? and started_at<?",a,b)[0]?.n;
  {let r=0,w=0;for(const x of q("select data from task_rework where finished_at>=? and finished_at<?",a,b)){const j=JSON.parse(x.data);r+=j.rework_ms??0;w+=j.work_ms??0}o.reworkPct=+(r/w*100).toFixed(1);}
  // shot checks / brief checks / wake gate
  o.haiku=Object.fromEntries(q("select kind||':'||verdict k,count(*) n from haiku_decisions where kind!='message_tag' and created_at>=? and created_at<? group by 1",a,b).map(r=>[r.k,r.n]));
  let hits = 0, gates = 0, known = 0, given = 0, top2 = 0;
  for (const p of q('SELECT id FROM projects WHERE archived = 0')) {
    const rows = R.reworkRows(p.id, a, b);
    for (const r of rows) for (const e of r.errors) if (!R.isGateReply(e.text)) hits++;
    const { groups, gates: g } = R.repeatsOf(rows, 50);
    gates += g;
    for (const j of R.judgeRepeats(p.id, groups)) { known += j.knownHits; given += j.given; top2 += j.top2; }
  }
  o.repeats = { hits, perTask: +(hits / Math.max(1, o.finished)).toFixed(1), gates, known, given, top2 };
}
const json = JSON.stringify(out, null, 1);
if (arg('--json')) writeFileSync(arg('--json')!, json);
else console.log(json);
