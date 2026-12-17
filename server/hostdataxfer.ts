import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { all, get, now, run } from './db.ts';
import type { Row } from './db.ts';
import { getChoice } from './settings.ts';
import { bundleDir, endKeys, helmUrlFor, hostDataDir, keyFor, keyId, stageDir } from './hostdata.ts';
import { BASH_INROOT, platformOf, PS_LIB, psRoot, psWrite, quote, relOf, shellPath, transport } from './hostwork.ts';
import type { Keep } from './hostwork.ts';

/**
 * The runner's half of host transfers (hostdata.ts): SSH carries the commands, the job's key and the status; the
 * data goes over HTTP to Helm's web service.
 *
 * Code: each host keeps a bare mirror per project (<root>/mirror/<project>.git). Helm remembers the last commit it
 * put there (host_mirrors) and builds a bundle of only the commits since (the whole history the first time), cached
 * here by range. The host downloads it with curl (resumable, rate-capped, DSCP CS1), fetches it into the mirror and
 * checks the job's commit out into src/ with its own index (.helm/index): a fresh workspace gets every file, a build
 * slot only what changed (unchanged files keep their times), then is cleaned to exactly the commit, kept folders aside.
 *
 * Outputs: one SSH round lists the files with their sizes and SHA-256; files Helm already has from the last run
 * (same path and hash) are copied here instead; the rest are uploaded in parallel by curl (--parallel, files over a
 * chunk in parts at their offsets), and every file is checked against its hash before it is moved into the results.
 * Parts that did not arrive are sent again (resume), at most twice.
 *
 * Any trouble that is not the job's fault (Helm's address unreachable from the host, no curl or git there, an upload
 * that never completes) falls back to the SSH tar of hostwork.ts, at low priority, and the job says why.
 */

/** Parallel transfers per upload, and the chunk big files are cut into (a multiple of 64 KiB). */
export const PARALLEL = 4;
let CHUNK = 32 << 20;
export function setChunk(bytes: number) {
  CHUNK = bytes;
}
const BLOCK = 65536;
/** The link speed is measured again after this long. */
const LINK_TTL = 24 * 3600_000;

export type Fallback = { fallback: string };

// ---------- the rate cap ----------

/** The share of the measured link a host transfer may use, in percent (100: no cap). */
export function capPercent(projectId: string): number {
  const v = Number(getChoice(projectId, 'host_transfer_cap'));
  return Number.isFinite(v) && v > 0 && v <= 100 ? v : 60;
}
/** curl's --limit-rate for one of `parallel` transfers, or 0 for none. */
export function rateFor(linkBps: number | null | undefined, cap: number, parallel = 1): number {
  if (!linkBps || cap >= 100) return 0;
  return Math.max(BLOCK, Math.floor((linkBps * cap) / 100 / parallel));
}

// ---------- git ----------

const git = (cwd: string, args: string[]) =>
  new Promise<{ code: number; out: string; err: string }>((done) => {
    const c = spawn('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (err = (err + d).slice(-4000)));
    c.on('close', (code) => done({ code: code ?? 1, out: out.trim(), err: err.trim() }));
    c.on('error', (e) => done({ code: 127, out: '', err: String(e) }));
  });

/**
 * A bundle of `commit` for a mirror that has `base` (null: everything), cached by range. Made in a scratch bare
 * repository that borrows the project's objects (alternates), so the project's own repository gets no ref.
 */
export async function bundleFor(project: Row, base: string | null, commit: string): Promise<{ file: string; bytes: number } | { error: string }> {
  const dir = bundleDir(project.id);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${base ?? 'full'}-${commit}.bundle`);
  if (existsSync(file)) {
    const t = new Date();
    utimesSync(file, t, t);
    return { file, bytes: statSync(file).size };
  }
  const scratch = join(hostDataDir(), 'git', `${project.id}.git`);
  if (!existsSync(join(scratch, 'objects'))) {
    mkdirSync(scratch, { recursive: true });
    const init = await git(scratch, ['init', '-q', '--bare']);
    if (init.code) return { error: `git init: ${init.err}` };
  }
  const common = await git(project.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common.code) return { error: `the project's repository: ${common.err}` };
  writeFileSync(join(scratch, 'objects', 'info', 'alternates'), `${join(common.out, 'objects')}\n`);
  const ref = `refs/helm/c/${commit}`;
  const set = await git(scratch, ['update-ref', ref, commit]);
  if (set.code) return { error: `update-ref: ${set.err}` };
  const tmp = `${file}.${process.pid}.tmp`;
  const made = await git(scratch, ['bundle', 'create', '-q', tmp, ref, ...(base ? [`^${base}`] : [])]);
  await git(scratch, ['update-ref', '-d', ref]);
  if (made.code) {
    rmSync(tmp, { force: true });
    return { error: `git bundle: ${made.err}` };
  }
  renameSync(tmp, file);
  return { file, bytes: statSync(file).size };
}

/** Bundles not used for three days go (the sweep). */
export function pruneBundles(at = Date.now()) {
  const root = join(hostDataDir(), 'bundles');
  if (!existsSync(root)) return;
  for (const p of readdirSync(root)) {
    for (const f of readdirSync(join(root, p))) {
      const file = join(root, p, f);
      try {
        if (at - statSync(file).mtimeMs > 3 * 24 * 3600_000) rmSync(file, { force: true });
      } catch {}
    }
  }
  // Staging folders whose key has ended or expired (normally removed when the job ends).
  const up = join(hostDataDir(), 'up');
  if (existsSync(up)) for (const k of readdirSync(up)) if (!get('SELECT id FROM host_keys WHERE id = ? AND ended_at IS NULL AND expires_at > ?', k, now())) rmSync(join(up, k), { recursive: true, force: true });
}

// ---------- Git LFS ----------

/** One file of the commit kept in Git LFS: its object id (SHA-256 of the content), size and path. */
export type LfsFile = { oid: string; size: number; path: string };
const POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize (\d+)\n/;

/**
 * The commit's LFS files, read from git alone (no git-lfs needed here): small blobs that are LFS pointers. The bundle
 * carries only these pointers, so the objects go to the host separately; checkouts run with the LFS filter off.
 */
export async function lfsFiles(projectPath: string, commit: string): Promise<LfsFile[]> {
  const tree = await new Promise<string>((done) => {
    const c = spawn('git', ['-C', projectPath, 'ls-tree', '-r', '-l', '-z', commit], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.on('close', () => done(out));
    c.on('error', () => done(''));
  });
  const small: { blob: string; path: string }[] = [];
  for (const e of tree.split('\0')) {
    const m = /^\d+ blob ([0-9a-f]{40,64}) +(\d+)\t(.+)$/s.exec(e);
    if (m && Number(m[2]) < 400) small.push({ blob: m[1], path: m[3] });
  }
  if (!small.length) return [];
  const raw = await new Promise<Buffer>((done) => {
    const c = spawn('git', ['-C', projectPath, 'cat-file', '--batch'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const parts: Buffer[] = [];
    c.stdout.on('data', (d) => parts.push(d));
    c.on('close', () => done(Buffer.concat(parts)));
    c.on('error', () => done(Buffer.alloc(0)));
    c.stdin.end(small.map((x) => x.blob).join('\n') + '\n');
  });
  const files: LfsFile[] = [];
  let at = 0;
  for (const x of small) {
    const nl = raw.indexOf(10, at);
    if (nl < 0) break;
    const head = raw.subarray(at, nl).toString().split(' ');
    const len = Number(head[2]);
    if (!Number.isFinite(len)) break;
    const body = raw.subarray(nl + 1, nl + 1 + len).toString();
    at = nl + 1 + len + 1;
    const m = POINTER.exec(body);
    if (m && !/[\n\r\\]/.test(x.path)) files.push({ oid: m[1], size: Number(m[2]), path: x.path });
  }
  return files;
}
/** Where the project keeps its LFS objects, and whether it has one. */
export async function lfsStore(projectPath: string): Promise<string | null> {
  const common = await git(projectPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return common.code ? null : join(common.out, 'lfs', 'objects');
}
export const lfsObject = (store: string, oid: string) => join(store, oid.slice(0, 2), oid.slice(2, 4), oid);

/** bash: the LFS objects the host's store lacks are downloaded (parallel, checked by hash), then put in place in src/. */
function bashLfs(pslug: string, files: LfsFile[]): string[] {
  if (!files.length) return [];
  return [
    'if command -v sha256sum >/dev/null 2>&1; then H() { sha256sum | cut -d" " -f1; }; else H() { shasum -a 256 | cut -d" " -f1; }; fi',
    `inroot "$ROOT/mirror/${pslug}.lfs"`,
    `L="$ROOT/mirror/${pslug}.lfs"`,
    'LIST="$WS/.helm/lfs.list"; CF="$WS/.helm/lfs.cfg"',
    `cat > "$LIST" <<'HELM_LFS_EOF'\n${files.map((f) => `${f.oid} ${f.size} ${f.path}`).join('\n')}\nHELM_LFS_EOF`,
    'printf "fail\\nsilent\\nshow-error\\nretry = 3\\nconnect-timeout = 10\\n" > "$CF"',
    'if [ -n "$RATE" ]; then printf "limit-rate = %s\\n" "$((R / ' + PARALLEL + ' > ' + BLOCK + ' ? R / ' + PARALLEL + ' : ' + BLOCK + '))" >> "$CF"; fi',
    'N=0; while read -r oid size path; do o="$L/$oid"; if [ -f "$o" ] && [ "$(wc -c < "$o" | tr -d " ")" = "$size" ]; then continue; fi; printf "url = \\"%s\\"\\noutput = \\"%s\\"\\n" "$U/lfs/$oid" "$o.part" >> "$CF"; N=$((N + 1)); done < "$LIST"',
    `if [ "$N" -gt 0 ]; then curl --parallel --parallel-max ${PARALLEL} $TOS -K "$CF"; fi`,
    'GOT=0; while read -r oid size path; do p="$L/$oid.part"; [ -f "$p" ] || continue; if [ "$(H < "$p")" = "$oid" ]; then GOT=$((GOT + size)); mv -f "$p" "$L/$oid"; else rm -f "$p"; fi; done < "$LIST"',
    // In place: a changed or new file gets the object, with the object's time (so a slot sees unchanged assets as unchanged).
    'MISS=0; while read -r oid size path; do o="$L/$oid"; d="$WS/src/$path"; if [ ! -f "$o" ]; then MISS=$((MISS + 1)); continue; fi; if [ ! -L "$d" ] && cmp -s "$o" "$d"; then continue; fi; rm -f "$d"; cp "$o" "$d" && touch -r "$o" "$d"; done < "$LIST"',
    'rm -f "$LIST" "$CF"',
    'echo "LFSGOT $GOT"; echo "LFSMISS $MISS"',
  ];
}

/** PowerShell: the same as bashLfs. */
function psLfs(pslug: string, files: LfsFile[]): string[] {
  if (!files.length) return [];
  return [
    `$L = InRoot $RR 'mirror/${pslug}.lfs' $true`,
    "$LIST = [IO.Path]::Combine($WS, '.helm', 'lfs.list'); $CF = [IO.Path]::Combine($WS, '.helm', 'lfs.cfg')",
    psWrite('$LIST', files.map((f) => `${f.oid} ${f.size} ${f.path}`).join('\n')),
    "$cfg = @('fail', 'silent', 'show-error', 'retry = 3', 'connect-timeout = 10')",
    `if ($RATE.Count) { $cfg += ('limit-rate = ' + [math]::Max(${BLOCK}, [long][math]::Floor($R / ${PARALLEL}))) }`,
    '$todo = @(); $items = @()',
    "foreach ($line in [IO.File]::ReadAllLines($LIST)) { if (-not $line) { continue }; $p = $line.Split(' ', 3); $items += ,$p; $o = [IO.Path]::Combine($L, $p[0]); if ([IO.File]::Exists($o) -and (New-Object IO.FileInfo $o).Length -eq [long]$p[1]) { continue }; $todo += $p[0]; $cfg += ('url = \"' + $U + '/lfs/' + $p[0] + '\"'); $cfg += ('output = \"' + ($o + '.part').Replace('\\', '\\\\') + '\"') }",
    `if ($todo.Count) { [IO.File]::WriteAllLines($CF, [string[]]$cfg); & curl.exe --parallel --parallel-max ${PARALLEL} @TOS -K $CF }`,
    '$GOT = 0',
    "foreach ($oid in $todo) { $o = [IO.Path]::Combine($L, $oid); $pt = $o + '.part'; if (-not [IO.File]::Exists($pt)) { continue }; if ((Get-FileHash -LiteralPath $pt -Algorithm SHA256).Hash.ToLower() -eq $oid) { $GOT += (New-Object IO.FileInfo $pt).Length; if ([IO.File]::Exists($o)) { [IO.File]::Delete($o) }; [IO.File]::Move($pt, $o) } else { [IO.File]::Delete($pt) } }",
    '$MISS = 0',
    "foreach ($p in $items) { $o = [IO.Path]::Combine($L, $p[0]); $d = [IO.Path]::Combine($S, $p[2]); if (-not [IO.File]::Exists($o)) { $MISS++; continue }; if ((IsLink $d)) { RemoveEntry $d } elseif ([IO.File]::Exists($d) -and (New-Object IO.FileInfo $d).Length -eq [long]$p[1] -and (Get-FileHash -LiteralPath $d -Algorithm SHA256).Hash.ToLower() -eq $p[0]) { continue }; [IO.File]::Copy($o, $d, $true); [IO.File]::SetLastWriteTimeUtc($d, [IO.File]::GetLastWriteTimeUtc($o)) }",
    'foreach ($f in $LIST, $CF) { if ([IO.File]::Exists($f)) { [IO.File]::Delete($f) } }',
    'Write-Output "LFSGOT $GOT"; Write-Output "LFSMISS $MISS"',
  ];
}

// ---------- the scripts ----------

export type CodeOpts = { root: string; ws: string; pslug: string; base: string; sha: string; bundle: boolean; slot: boolean; keep: Keep[]; link: number; needLink: boolean; cap: number; lfs?: LfsFile[] };

/** Reachability (and the link speed when asked) from the host, in bash: exits 11 when Helm cannot be reached. */
const bashReach = (url: string, needLink: boolean) => [
  'TOS=""; if curl --help all 2>/dev/null | grep -q -- "--ip-tos"; then TOS="--ip-tos 32"; fi',
  needLink
    ? `P="$(curl -sS -o /dev/null --connect-timeout 5 --max-time 60 $TOS -w '%{http_code} %{speed_download}' "$U/probe?mb=16" 2>&1)"`
    : `P="$(curl -sS -o /dev/null --connect-timeout 5 --max-time 15 $TOS -w '%{http_code} 0' "$U/probe?mb=0" 2>&1)"`,
  `case "$P" in "200 "*) ;; *) echo "Helm is not reachable at ${url} from the host ($P)" >&2; exit 11;; esac`,
];

export function bashFetchCode(url: string, key: string, o: CodeOpts): string {
  const g = 'g() { git -c core.autocrlf=false -c core.symlinks=true -c filter.lfs.process= -c filter.lfs.smudge=cat -c filter.lfs.required=false --git-dir="$M" --work-tree="$WS/src" "$@"; }';
  return [
    `ROOT=${shellPath(o.root)}`,
    `WS=${shellPath(o.ws)}`,
    `U='${url}/hostdata/${key}'`,
    'command -v curl >/dev/null 2>&1 || { echo "curl is not installed on the host" >&2; exit 11; }',
    'command -v git >/dev/null 2>&1 || { echo "git is not installed on the host" >&2; exit 11; }',
    'mkdir -p "$ROOT" && RR="$(cd "$ROOT" && pwd -P)" || exit 4',
    BASH_INROOT,
    'inroot "$ROOT/mirror"',
    `M="$ROOT/mirror/${o.pslug}.git"`,
    'if [ -L "$M" ]; then echo "refused: the mirror is a symlink" >&2; exit 4; fi',
    ...bashReach(url, o.needLink),
    `LINK=${Math.floor(o.link)}`,
    ...(o.needLink ? ['S="${P#200 }"; S="${S%%.*}"; S="${S%%,*}"', 'if [ "$S" -gt 0 ] 2>/dev/null; then LINK=$S; echo "LINK $LINK"; fi'] : []),
    `RATE=""; if [ ${o.cap} -lt 100 ] && [ "$LINK" -gt 0 ]; then R=$((LINK * ${o.cap} / 100)); [ "$R" -lt ${BLOCK} ] && R=${BLOCK}; RATE="--limit-rate $R"; fi`,
    ...(o.bundle
      ? [
          'B="$WS/.helm/code.bundle"',
          'rm -f "$B"',
          'curl -fsS --retry 5 --retry-delay 2 --connect-timeout 10 -C - $RATE $TOS -o "$B" "$U/bundle" || { echo "Downloading the code from Helm failed" >&2; rm -f "$B"; exit 13; }',
          '[ -d "$M" ] || git init -q --bare "$M" || exit 13',
          `if ! E="$(git -C "$M" fetch -q "$B" 'refs/helm/c/${o.sha}:refs/helm/c/${o.sha}' 2>&1)"; then rm -f "$B"; case "$E" in *rerequisite*) echo "$E" >&2; exit 12;; esac; echo "git fetch: $E" >&2; exit 13; fi`,
          'rm -f "$B"',
        ]
      : []),
    `git -C "$M" cat-file -e '${o.sha}^{commit}' 2>/dev/null || { echo "the mirror does not have the commit" >&2; exit 12; }`,
    'export GIT_INDEX_FILE="$WS/.helm/index"',
    g,
    `g read-tree --reset -u '${o.sha}' || { echo "checkout failed" >&2; exit 13; }`,
    ...(o.slot ? [`g clean -ffdxq ${o.keep.map((k) => `-e '/${k.path}'`).join(' ')} || { echo "cleaning src/ failed" >&2; exit 13; }`] : []),
    ...bashLfs(o.pslug, o.lfs ?? []),
    'echo OK',
  ].join('\n');
}

/** PowerShell: a native command's output (stderr too) as one text, without PowerShell 5.1 turning stderr into errors. */
const PS_NATIVE = String.raw`function X { $ErrorActionPreference = 'Continue'; $o = & $args[0] @($args | Select-Object -Skip 1) 2>&1 | ForEach-Object { "$_" }; return ($o -join ' ') }`;
const psReach = (url: string, needLink: boolean) => [
  "if (-not (Get-Command curl.exe -ErrorAction SilentlyContinue)) { Fail 11 'curl.exe is not on the host' }",
  "$TOS = @(); if ((& curl.exe --help all) -match '--ip-tos') { $TOS = @('--ip-tos', '32') }",
  needLink
    ? `$P = X curl.exe -sS -o NUL --connect-timeout 5 --max-time 60 @TOS -w '%{http_code} %{speed_download}' "$U/probe?mb=16"`
    : `$P = X curl.exe -sS -o NUL --connect-timeout 5 --max-time 15 @TOS -w '%{http_code} 0' "$U/probe?mb=0"`,
  `if (-not ("$P" -match '^200 (\\d+)')) { Fail 11 "Helm is not reachable at ${url} from the host ($P)" }`,
  '$SPEED = [long]$Matches[1]',
];

export function psFetchCode(url: string, key: string, o: CodeOpts): string {
  const g = (args: string) => `X git -c core.autocrlf=false -c filter.lfs.process= -c filter.lfs.smudge=cat -c filter.lfs.required=false --git-dir="$M" --work-tree="$S" ${args}`;
  return [
    PS_LIB,
    psRoot(o.root),
    PS_NATIVE,
    `$WS = InRoot $RR '${relOf(o.root, o.ws)}' $false`,
    "if (-not $WS) { Fail 4 'no workspace' }",
    "$S = [IO.Path]::Combine($WS, 'src')",
    `$U = '${url}/hostdata/${key}'`,
    "if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Fail 11 'git is not installed on the host' }",
    "$MD = InRoot $RR 'mirror' $true",
    `$M = [IO.Path]::Combine($MD, '${o.pslug}.git')`,
    "if (IsLink $M) { Fail 4 'refused: the mirror is a link' }",
    ...psReach(url, o.needLink),
    `$LINK = [long]${Math.floor(o.link)}`,
    ...(o.needLink ? ['if ($SPEED -gt 0) { $LINK = $SPEED; Write-Output "LINK $LINK" }'] : []),
    `$RATE = @(); if (${o.cap} -lt 100 -and $LINK -gt 0) { $R = [math]::Max(${BLOCK}, [long][math]::Floor($LINK * ${o.cap} / 100)); $RATE = @('--limit-rate', "$R") }`,
    ...(o.bundle
      ? [
          "$B = [IO.Path]::Combine($WS, '.helm', 'code.bundle')",
          'if (Exists $B) { [IO.File]::Delete($B) }',
          '$o = X curl.exe -fsS --retry 5 --retry-delay 2 --connect-timeout 10 -C - @RATE @TOS -o $B "$U/bundle"',
          'if ($LASTEXITCODE) { Fail 13 "Downloading the code from Helm failed: $o" }',
          'if (-not [IO.Directory]::Exists($M)) { $o = X git init -q --bare $M; if ($LASTEXITCODE) { Fail 13 "git init: $o" } }',
          `$o = X git -C $M fetch -q $B 'refs/helm/c/${o.sha}:refs/helm/c/${o.sha}'`,
          '$c = $LASTEXITCODE; [IO.File]::Delete($B)',
          "if ($c) { if ($o -match 'rerequisite') { Fail 12 $o }; Fail 13 \"git fetch: $o\" }",
        ]
      : []),
    `$o = X git -C $M cat-file -e '${o.sha}^{commit}'`,
    "if ($LASTEXITCODE) { Fail 12 'the mirror does not have the commit' }",
    "$env:GIT_INDEX_FILE = [IO.Path]::Combine($WS, '.helm', 'index')",
    `$o = ${g(`read-tree --reset -u '${o.sha}'`)}`,
    'if ($LASTEXITCODE) { Fail 13 "checkout failed: $o" }',
    ...(o.slot ? [`$o = ${g(`clean -ffdxq ${o.keep.map((k) => `-e '/${k.path}'`).join(' ')}`)}`, 'if ($LASTEXITCODE) { Fail 13 "cleaning src/ failed: $o" }'] : []),
    ...psLfs(o.pslug, o.lfs ?? []),
    "Write-Output 'OK'",
  ].join('\n');
}

/** Lists the outputs' files: `F <sha256> <size> <path>`, `LINK <path>`, `MISSING <path>`, `BADNAME <path>`. */
export function bashManifest(url: string, key: string, ws: string, outputs: string[]): string {
  return [
    `WS=${shellPath(ws)}`,
    'cd "$WS" || exit 4',
    `U='${url}/hostdata/${key}'`,
    'command -v curl >/dev/null 2>&1 || { echo "curl is not installed on the host" >&2; exit 11; }',
    ...bashReach(url, false),
    'if command -v sha256sum >/dev/null 2>&1; then H() { sha256sum | cut -d" " -f1; }; else H() { shasum -a 256 | cut -d" " -f1; }; fi',
    "NL='\n'",
    `for o in ${outputs.map(quote).join(' ')}; do`,
    '  if [ -L "$o" ]; then printf "LINK %s\\n" "$o"; continue; fi',
    '  if [ ! -e "$o" ]; then printf "MISSING %s\\n" "$o"; continue; fi',
    '  find "$o" -type l -print0 | while IFS= read -r -d "" f; do printf "LINK %s\\n" "${f//$NL/?}"; done',
    '  find "$o" -type f -print0 | while IFS= read -r -d "" f; do',
    '    case "$f" in *"$NL"*|*\\\\*) printf "BADNAME %s\\n" "${f//$NL/?}"; continue;; esac',
    '    s=$(wc -c < "$f" | tr -d " "); h=$(H < "$f")',
    '    printf "F %s %s %s\\n" "$h" "$s" "$f"',
    '  done',
    'done',
  ].join('\n');
}

export function psManifest(url: string, key: string, root: string, ws: string, outputs: string[]): string {
  return [
    PS_LIB,
    psRoot(root),
    PS_NATIVE,
    `$WS = InRoot $RR '${relOf(root, ws)}' $false`,
    "if (-not $WS) { Fail 4 'no workspace' }",
    `$U = '${url}/hostdata/${key}'`,
    ...psReach(url, false),
    'function Line($p, $r) { $len = (New-Object IO.FileInfo $p).Length; $h = (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLower(); Write-Output "F $h $len $r" }',
    'function Walk($p, $rel) { foreach ($e in [IO.Directory]::GetFileSystemEntries($p)) { $r = $rel + "/" + [IO.Path]::GetFileName($e); if (IsLink $e) { Write-Output "LINK $r" } elseif ([IO.Directory]::Exists($e)) { Walk $e $r } else { Line $e $r } } }',
    `foreach ($o in @(${outputs.map((o) => `'${o}'`).join(', ')})) {`,
    '  $p = [IO.Path]::Combine($WS, $o)',
    '  if (IsLink $p) { Write-Output "LINK $o" } elseif ([IO.Directory]::Exists($p)) { Walk $p $o } elseif ([IO.File]::Exists($p)) { Line $p $o } else { Write-Output "MISSING $o" }',
    '}',
  ].join('\n');
}

/** One upload: a whole file, or one part of a big one (cut on the host into .helm/parts first). */
export type Item = { path: string; off: number; len: number; whole: boolean };
const cfgString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
export const outUrl = (url: string, key: string, path: string, off: number) => `${url}/hostdata/${key}/out/${path.split('/').map(encodeURIComponent).join('/')}?offset=${off}`;

/** curl's config: the shared options, then one url and upload-file per transfer. */
function curlConfig(url: string, key: string, rate: number, entries: { item: Item; file: string }[]): string {
  return [
    'fail',
    'silent',
    'show-error',
    'retry = 3',
    'retry-delay = 1',
    'connect-timeout = 10',
    'header = "Content-Type: application/octet-stream"',
    ...(rate ? [`limit-rate = ${rate}`] : []),
    ...entries.flatMap((e) => [`url = ${cfgString(outUrl(url, key, e.item.path, e.item.off))}`, `upload-file = ${cfgString(e.file)}`]),
    '',
  ].join('\n');
}
/** One transfer's share of the batch's cap: the total split among the transfers that really run at once. */
const perTransfer = (total: number, n: number) => (total ? Math.max(BLOCK, Math.floor(total / Math.max(1, Math.min(PARALLEL, n)))) : 0);
/** Whole files in one parallel curl; parts of big files in batches of PARALLEL, each cut out just before it goes. */
function batches(items: Item[]): { item: Item; file: string }[][] {
  const out: { item: Item; file: string }[][] = [];
  const whole = items.filter((i) => i.whole).map((item) => ({ item, file: item.path }));
  if (whole.length) out.push(whole);
  const parts = items.filter((i) => !i.whole);
  for (let i = 0; i < parts.length; i += PARALLEL) out.push(parts.slice(i, i + PARALLEL).map((item, j) => ({ item, file: `.helm/parts/${j}` })));
  return out;
}

/** `rate`: the cap for all of an upload's transfers together (bytes/s, 0: none). */
export function bashUpload(url: string, key: string, ws: string, items: Item[], rate: number): string {
  const lines = [`WS=${shellPath(ws)}`, 'cd "$WS" || exit 4', 'TOS=""; if curl --help all 2>/dev/null | grep -q -- "--ip-tos"; then TOS="--ip-tos 32"; fi', 'rm -rf .helm/parts; mkdir -p .helm/parts', 'RC=0'];
  batches(items).forEach((b, n) => {
    for (const e of b) if (!e.item.whole) lines.push(`dd if=${quote(e.item.path)} of=${e.file} bs=${BLOCK} skip=${e.item.off / BLOCK} count=${Math.ceil(e.item.len / BLOCK)} 2>/dev/null`);
    lines.push(`cat > .helm/up${n}.cfg <<'HELM_CFG_EOF'\n${curlConfig(url, key, perTransfer(rate, b.length), b)}HELM_CFG_EOF`);
    lines.push(`curl --parallel --parallel-max ${PARALLEL} $TOS -K .helm/up${n}.cfg || RC=$?`);
    lines.push('rm -f .helm/parts/*');
  });
  lines.push('rm -rf .helm/parts .helm/up*.cfg', 'exit $RC');
  return lines.join('\n');
}

export function psUpload(url: string, key: string, root: string, ws: string, items: Item[], rate: number): string {
  const lines = [
    PS_LIB,
    psRoot(root),
    `$WS = InRoot $RR '${relOf(root, ws)}' $false`,
    "if (-not $WS) { Fail 4 'no workspace' }",
    "$ErrorActionPreference = 'Continue'",
    'Set-Location -LiteralPath $WS; [Environment]::CurrentDirectory = $WS',
    "$TOS = @(); if ((& curl.exe --help all) -match '--ip-tos') { $TOS = @('--ip-tos', '32') }",
    "$PD = [IO.Path]::Combine($WS, '.helm', 'parts'); if ([IO.Directory]::Exists($PD)) { RemoveTree $PD } else { [void][IO.Directory]::CreateDirectory($PD) }",
    'function Part($src, $dst, $off, $len) { $i = [IO.File]::OpenRead([IO.Path]::Combine($WS, $src)); $o = [IO.File]::Create([IO.Path]::Combine($WS, $dst)); $i.Position = $off; $buf = New-Object byte[] 1048576; $left = $len; while ($left -gt 0) { $n = $i.Read($buf, 0, [int][Math]::Min($buf.Length, $left)); if ($n -le 0) { break }; $o.Write($buf, 0, $n); $left -= $n }; $o.Close(); $i.Close() }',
    '$RC = 0',
  ];
  batches(items).forEach((b, n) => {
    for (const e of b) if (!e.item.whole) lines.push(`Part '${e.item.path.replace(/'/g, "''")}' '${e.file}' ${e.item.off} ${e.item.len}`);
    lines.push(psWrite(`[IO.Path]::Combine($WS, '.helm', 'up${n}.cfg')`, curlConfig(url, key, perTransfer(rate, b.length), b)));
    lines.push(`& curl.exe --parallel --parallel-max ${PARALLEL} @TOS -K ([IO.Path]::Combine($WS, '.helm', 'up${n}.cfg'))`, 'if ($LASTEXITCODE) { $RC = $LASTEXITCODE }', 'RemoveTree $PD');
  });
  lines.push('[IO.Directory]::Delete($PD)', "foreach ($f in [IO.Directory]::GetFiles([IO.Path]::Combine($WS, '.helm'), 'up*.cfg')) { [IO.File]::Delete($f) }", 'exit $RC');
  return lines.join('\n');
}

// ---------- the flows ----------

const why = (r: { err: string; out: string }) => (r.err || r.out).trim().split('\n').filter((l) => l.trim()).slice(-3).join(' ').slice(0, 300);

/**
 * The job's code into its workspace over HTTP. Returns the bytes downloaded, or a fallback with why (the caller then
 * sends it over SSH). Never for this machine.
 */
export async function sendCode(o: { host: Row; project: Row; ws: Row; root: string; pslug: string; commit: string; slot: boolean; keep: Keep[] }): Promise<{ bytes: number; note: string } | Fallback> {
  const { host, project, ws } = o;
  if (host.is_local) return { fallback: '' };
  const url = helmUrlFor(host);
  const key = keyFor(ws);
  const kid = keyId(key)!;
  const windows = platformOf(host) === 'windows';
  const cap = capPercent(project.id);
  let base: string | null = get('SELECT commit_sha FROM host_mirrors WHERE host_id = ? AND project_id = ?', host.id, project.id)?.commit_sha ?? null;
  if (base && (await git(project.path, ['cat-file', '-e', `${base}^{commit}`])).code !== 0) base = null;
  let needLink = !host.link_bps || now() - Number(host.link_at ?? 0) > LINK_TTL;
  // The commit's LFS objects that Helm has (the rest stay pointers, as they are here).
  const store = await lfsStore(project.path);
  const all = store ? await lfsFiles(project.path, o.commit) : [];
  const lfs = all.filter((f) => existsSync(lfsObject(store!, f.oid)));
  if (lfs.length) run('UPDATE host_keys SET lfs_dir = ?, lfs = ? WHERE id = ?', store, JSON.stringify([...new Set(lfs.map((f) => f.oid))]), kid);
  for (let attempt = 0; attempt < 2; attempt++) {
    let bytes = 0;
    const want = base !== o.commit;
    if (want) {
      const b = await bundleFor(project, base, o.commit);
      if ('error' in b) return { fallback: `Helm could not bundle the code (${b.error.slice(0, 200)})` };
      run('UPDATE host_keys SET bundle = ? WHERE id = ?', b.file, kid);
      bytes = b.bytes;
    }
    const opts: CodeOpts = { root: o.root, ws: ws.path, pslug: o.pslug, base: base ?? '', sha: o.commit, bundle: want, slot: o.slot, keep: o.keep, link: Number(host.link_bps ?? 0), needLink, cap, lfs };
    const r = await transport(host, windows ? psFetchCode(url, key, opts) : bashFetchCode(url, key, opts));
    const link = /^LINK (\d+)/m.exec(r.out);
    if (link && Number(link[1]) > 0) {
      // A short probe underestimates a fast link (TCP is still ramping up): a recent higher figure stands.
      const recent = now() - Number(host.link_at ?? 0) < 7 * LINK_TTL ? Number(host.link_bps ?? 0) : 0;
      run('UPDATE hosts SET link_bps = ?, link_at = ? WHERE id = ?', Math.max(recent, Number(link[1])), now(), host.id);
      needLink = false;
    }
    if (r.code === 0 && /^OK\s*$/m.test(r.out)) {
      run('INSERT OR REPLACE INTO host_mirrors (host_id, project_id, commit_sha, at) VALUES (?,?,?,?)', host.id, project.id, o.commit, now());
      const got = Number(/^LFSGOT (\d+)/m.exec(r.out)?.[1] ?? 0);
      const missing = all.length - lfs.length;
      return { bytes: bytes + got, note: missing ? `${missing} Git LFS file${missing === 1 ? '' : 's'} not on Helm, left as pointers` : '' };
    }
    // The mirror lost what Helm thought it had: once more with everything.
    if (r.code === 12 && base) {
      base = null;
      continue;
    }
    return { fallback: why(r) || `the HTTP transfer failed (exit ${r.code})` };
  }
  return { fallback: 'the mirror on the host could not take the code' };
}

const sha256File = (file: string) =>
  new Promise<string>((done, fail) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', (d) => h.update(d)).on('error', fail).on('end', () => done(h.digest('hex')));
  });
/** A path from the host's listing that may become a file under the results: relative, plain segments, printable. */
export function outPathOk(p: string): boolean {
  if (!p || p.length > 1000 || p.startsWith('/') || /[\x00-\x1f\x7f\\]/.test(p)) return false;
  return p.split('/').every((s) => s && s !== '.' && s !== '..');
}

/**
 * The outputs back over HTTP into `results`. Returns the bytes that crossed the network and how many files were
 * already here, an error that is the job's (a link, a missing output), or a fallback with why.
 */
export async function fetchOutputs(host: Row, w: Row, outputs: string[], results: string): Promise<{ bytes: number; files: number; skipped: number } | Fallback | { error: string }> {
  if (host.is_local) return { fallback: '' };
  const url = helmUrlFor(host);
  const key = keyFor(w);
  const kid = keyId(key)!;
  const windows = platformOf(host) === 'windows';
  const root = String(host.work_root || '~/.helm-work').replace(/\/+$/, '');
  const outs = outputs.map((o) => o.replace(/\/+$/, ''));
  const listed = await transport(host, windows ? psManifest(url, key, root, w.path, outs) : bashManifest(url, key, w.path, outs));
  if (listed.code !== 0) return { fallback: why(listed) || `listing the outputs failed (exit ${listed.code})` };
  const files: { path: string; size: number; sha: string }[] = [];
  for (const line of listed.out.split('\n').map((l) => l.replace(/\r$/, ''))) {
    const m = /^(F|LINK|MISSING|BADNAME) (.*)$/.exec(line);
    if (!m) continue;
    if (m[1] === 'LINK') return { error: `The outputs were not taken: ${m[2]} is a link` };
    if (m[1] === 'MISSING') return { error: `Copying the outputs back failed: ${m[2]} does not exist in the workspace` };
    if (m[1] === 'BADNAME') return { fallback: `an output has a name HTTP transfers do not take (${m[2].slice(0, 80)})` };
    const f = /^([0-9a-f]{64}) (\d+) (.+)$/.exec(m[2]);
    if (!f) return { fallback: 'the host listed the outputs in a form Helm did not expect' };
    const path = f[3].replace(/^\.\//, '');
    if (!outPathOk(path) || (windows && /[^\x20-\x7e]/.test(path))) return { fallback: `an output has a name HTTP transfers do not take (${path.slice(0, 80)})` };
    files.push({ path, size: Number(f[2]), sha: f[1] });
  }
  const dest = (p: string) => {
    const d = resolve(results, p);
    if (!d.startsWith(resolve(results) + '/')) throw new Error(`${p} leaves the results`);
    return d;
  };
  // Files Helm already has from the last run, same path and hash: copied here, not sent again.
  const send: typeof files = [];
  let skipped = 0;
  for (const f of files) {
    const prev = get('SELECT * FROM host_out_files WHERE host_id = ? AND project_id = ? AND path = ?', host.id, w.project_id, f.path);
    if (prev && prev.sha === f.sha && existsSync(prev.file) && statSync(prev.file).size === f.size && (await sha256File(prev.file)) === f.sha) {
      mkdirSync(dirname(dest(f.path)), { recursive: true });
      if (resolve(prev.file) !== dest(f.path)) copyFileSync(prev.file, dest(f.path));
      skipped++;
    } else send.push(f);
  }
  // The manifest the web service accepts, and a staging file of the right size for each.
  run('DELETE FROM host_uploads WHERE key_id = ?', kid);
  run('DELETE FROM host_upload_parts WHERE key_id = ?', kid);
  const stage = stageDir(kid);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  send.forEach((f, n) => {
    run('INSERT INTO host_uploads (key_id, n, path, size, sha, chunk) VALUES (?,?,?,?,?,?)', kid, n, f.path, f.size, f.sha, CHUNK);
    writeFileSync(join(stage, String(n)), '');
    truncateSync(join(stage, String(n)), f.size);
  });
  const offsets = (size: number) => (size === 0 ? [0] : Array.from({ length: Math.ceil(size / CHUNK) }, (_, i) => i * CHUNK));
  const rate = rateFor(host.link_bps, capPercent(w.project_id));
  let bytes = 0;
  let lastErr = '';
  // Up to three rounds: each sends only the parts the web service has not recorded yet.
  for (let round = 0; round < 3; round++) {
    const have = new Set(all('SELECT n, off FROM host_upload_parts WHERE key_id = ?', kid).map((p) => `${p.n}:${p.off}`));
    const items: Item[] = [];
    send.forEach((f, n) => {
      for (const off of offsets(f.size)) if (!have.has(`${n}:${off}`)) items.push({ path: f.path, off, len: Math.min(CHUNK, f.size - off), whole: f.size <= CHUNK });
    });
    if (!items.length) break;
    bytes += items.reduce((a, i) => a + i.len, 0);
    const r = await transport(host, windows ? psUpload(url, key, root, w.path, items, rate) : bashUpload(url, key, w.path, items, rate));
    if (r.code !== 0) lastErr = why(r);
  }
  for (const [n, f] of send.entries()) {
    const parts = Number(get('SELECT COUNT(*) AS c FROM host_upload_parts WHERE key_id = ? AND n = ?', kid, n)?.c ?? 0);
    if (parts !== offsets(f.size).length) return { fallback: `the HTTP upload did not complete (${f.path}${lastErr ? `: ${lastErr}` : ''})` };
    if ((await sha256File(join(stage, String(n)))) !== f.sha) return { fallback: `${f.path} arrived with the wrong hash` };
  }
  for (const [n, f] of send.entries()) {
    const d = dest(f.path);
    mkdirSync(dirname(d), { recursive: true });
    rmSync(d, { force: true, recursive: true });
    renameSync(join(stage, String(n)), d);
  }
  for (const f of files) run('INSERT OR REPLACE INTO host_out_files (host_id, project_id, path, sha, size, file, at) VALUES (?,?,?,?,?,?,?)', host.id, w.project_id, f.path, f.sha, f.size, dest(f.path), now());
  rmSync(stage, { recursive: true, force: true });
  return { bytes, files: files.length, skipped };
}

export { endKeys };
