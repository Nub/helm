// The prompt trial's report (server/checks/prompttrial.ts): a table per task, totals, what the short prompt stopped
// doing, and the chart data (cost per task for both arms; pass rate). Pure: results in, markdown and chart out.
import { CUTS } from './short.ts';

type R = Record<string, any>;
const M = (n: number) => (n / 1e6).toFixed(2);
const K = (n: number) => (n / 1e3).toFixed(0) + "k";
// List prices per million tokens for Opus (tokenwaste.ts PRICE): input (cache writes 1.25x), output, cache read.
export const usd = (t: R = {}) => (((t.new ?? 0) + (t.writes ?? 0)) * 4 * 1.25 + (t.out ?? 0) * 20 + (t.rereads ?? 0) * 0.2) / 1e6;
const min = (ms: number) => (ms / 60000).toFixed(0);
const ARMS = ['today', 'short'] as const;

export function report({ spent, kept = spent, stopWhy, pairs, skipped, armCap }: { spent: number; kept?: number; stopWhy: string; pairs: { p: R; today: R; short: R }[]; skipped: R[]; armCap: number }) {
  const rows = pairs.flatMap(({ p, today, short }) =>
    [today, short].map((a) => [
      a.arm === 'today' ? p.id : '',
      a.arm === 'today' ? String(p.lines) : '',
      a.arm,
      `${a.outcome}${a.passed ? ' ✓' : ' ✗'}`,
      M(a.tokens?.counted ?? 0),
      M(a.tokens?.new ?? 0),
      M(a.tokens?.writes ?? 0),
      M(a.tokens?.rereads ?? 0),
      K(a.tokens?.out ?? 0),
      '$' + usd(a.tokens).toFixed(2),
      String(a.turns ?? 0),
      String(a.toolCalls ?? 0),
      min(a.wallMs ?? 0),
      `${a.helm?.worklistDone ?? 0}/${a.helm?.worklistItems ?? 0}`,
      String(a.helm?.previews ?? 0),
      String(a.helm?.completeRefusals ?? 0),
      String(a.outsideTouches?.length ?? 0),
    ]),
  );
  const sum = (arm: (typeof ARMS)[number], f: (a: R) => number) => pairs.reduce((n, x) => n + (Number(f(x[arm])) || 0), 0);
  const total = (arm: (typeof ARMS)[number]) => ({
    passed: sum(arm, (a) => (a.passed ? 1 : 0)),
    done: sum(arm, (a) => (a.outcome === 'done' ? 1 : 0)),
    counted: sum(arm, (a) => a.tokens?.counted),
    rereads: sum(arm, (a) => a.tokens?.rereads),
    out: sum(arm, (a) => a.tokens?.out),
    usd: sum(arm, (a) => usd(a.tokens)),
    turns: sum(arm, (a) => a.turns),
    wall: sum(arm, (a) => a.wallMs),
    worklist: sum(arm, (a) => (a.helm?.worklistItems ? 1 : 0)),
    worklistKept: sum(arm, (a) => (a.helm?.worklistItems && a.helm.worklistDone === a.helm.worklistItems ? 1 : 0)),
    previews: sum(arm, (a) => a.helm?.previews),
    refusals: sum(arm, (a) => a.helm?.completeRefusals),
    discoveries: sum(arm, (a) => (a.helm?.discoveries ? 1 : 0)),
    knowledge: sum(arm, (a) => (a.helm?.knowledge ? 1 : 0)),
    journal: sum(arm, (a) => a.helm?.journal),
    ticks: sum(arm, (a) => (a.helm?.doneWhenTicks && a.helm.doneWhenTicks !== '[]' ? 1 : 0)),
    asks: sum(arm, (a) => a.helm?.askManager),
    outside: sum(arm, (a) => (a.outsideTouches?.length ? 1 : 0)),
    merged: sum(arm, (a) => (a.merged ? 1 : 0)),
  });
  const T = total('today');
  const S = total('short');
  const n = pairs.length;
  const words = pairs[0] ? `${pairs[0].short.promptWords?.given ?? '?'} words against ${pairs[0].today.promptWords?.given ?? '?'}` : '';
  const md = [
    `# Prompt trial: today's builder prompt against a short one`,
    ``,
    `${n} pair(s) of real Opus builders on past Skilled tasks of this project, same brief and base commit; the short system prompt is ${words}. Spent **${M(spent)}M counted tokens** (new input + cache writes + output) in all${kept < spent ? ` (${M(kept)}M in the runs shown; the rest went to runs that were redone)` : ""}.${stopWhy ? ` ${stopWhy[0].toUpperCase()}${stopWhy.slice(1)}.` : ''}`,
    ``,
    `| | today | short |`,
    `|---|---|---|`,
    `| passed (finished; npm test fails nothing the reference solution passes) | ${T.passed}/${n} | ${S.passed}/${n} |`,
    `| finished through complete_task | ${T.done}/${n} | ${S.done}/${n} |`,
    `| merged to the main line | ${T.merged}/${n} | ${S.merged}/${n} |`,
    `| counted tokens | ${M(T.counted)}M | ${M(S.counted)}M |`,
    `| cache re-reads | ${M(T.rereads)}M | ${M(S.rereads)}M |`,
    `| output | ${K(T.out)} | ${K(S.out)} |`,
    `| list-price cost (Opus; re-reads at a tenth of input) | $${T.usd.toFixed(2)} | $${S.usd.toFixed(2)} |`,
    `| turns | ${T.turns} | ${S.turns} |`,
    `| wall time | ${min(T.wall)} min | ${min(S.wall)} min |`,
    `| kept a worklist (all done at the end) | ${T.worklist} (${T.worklistKept}) | ${S.worklist} (${S.worklistKept}) |`,
    `| previews posted | ${T.previews} | ${S.previews} |`,
    `| Done when ticked | ${T.ticks} | ${S.ticks} |`,
    `| recorded a discovery / a knowledge note | ${T.discoveries} / ${T.knowledge} | ${S.discoveries} / ${S.knowledge} |`,
    `| journal entries | ${T.journal} | ${S.journal} |`,
    `| complete_task refusals | ${T.refusals} | ${S.refusals} |`,
    `| asked the director | ${T.asks} | ${S.asks} |`,
    `| changed files outside touches | ${T.outside} | ${S.outside} |`,
    ``,
    `## Per task`,
    ``,
    `| task | lines | arm | outcome | counted M | new | writes | re-reads | out | \$ | turns | tools | min | worklist | previews | refusals | outside |`,
    `|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
    ``,
    `Outcome: done (complete_task accepted), stopped (ended its turn unfinished with nothing to wake it: no watchdog here), capped (over ${M(armCap)}M), timeout, closed. ✓ = done, and the harness ran \`npm test\` on what it left: no test failed that the task's own finished code passes here.`,
    ``,
    `## What the short prompt cuts`,
    ``,
    ...CUTS.map((c) => `- ${c}`),
    ``,
    `## Tasks left out by the rule`,
    ``,
    ...skipped.slice(0, 30).map((s) => `- ${s.id}: ${s.why}`),
  ].join('\n');
  const chart = {
    cost: {
      type: 'bar',
      labels: pairs.map((x) => x.p.id),
      series: ARMS.map((arm) => ({ name: arm === 'today' ? "Today's prompt" : 'Short prompt', values: pairs.map((x) => Number(usd(x[arm].tokens).toFixed(2))) })),
      unit: "$",
    },
    pass: {
      type: 'bar',
      labels: ["Today's prompt", 'Short prompt'],
      series: [
        { name: 'Pass rate', values: [n ? Math.round((100 * T.passed) / n) : 0, n ? Math.round((100 * S.passed) / n) : 0] },
      ],
      unit: '%',
    },
  };
  return { md, chart, totals: { today: T, short: S } };
}
