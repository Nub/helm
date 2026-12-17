/**
 * Live host stats for the Hosts page (hosts.ts health check): CPU use and load, memory, disk of the Helm root (or home)
 * volume, and per GPU its use and memory. One collector per platform, run in the health check's one SSH round (the
 * local host runs the same Unix script). Every value a host cannot give is null, shown as "—": a missing tool is never
 * an error. Pure parsers here so tests run them on sample outputs.
 */

export type Used = { used: number; total: number };
export type Gpu = { util: number | null; mem: Used | null };
/** A process using the GPU: its pid, name and memory in MiB (null when the driver does not say). */
export type GpuProc = { pid: number; name: string; mem: number | null };
/** gpu_procs: what runs on the GPUs now, so a GPU in use with no lease held shows (hosts.ts gpuAlert). */
/** gpu_info: the first GPU's name and driver (macOS: the chip and the OS version, which ships its GPU driver). Baselines key perf results on it. */
export type GpuInfo = { name: string; driver: string };
/** sccache: where the runner finds sccache (compilecache.ts), '' when it does not, null when not looked for. */
export type HostStats = { cpu: number | null; load: string; cpus: number | null; mem: Used | null; disk: Used | null; gpus: Gpu[]; gpu_procs?: GpuProc[]; gpu_info?: GpuInfo | null; sccache?: string | null };

const EMPTY: HostStats = { cpu: null, load: '', cpus: null, mem: null, disk: null, gpus: [], gpu_procs: [] };

/** A path for the shell, single-quoted (a leading ~/ becomes $HOME). */
function shPath(p: string): string {
  const raw = p.trim() || '~';
  if (raw === '~') return '"$HOME"';
  if (raw.startsWith('~/')) return `"$HOME"/'${raw.slice(2).replace(/'/g, `'\\''`)}'`;
  return `'${raw.replace(/'/g, `'\\''`)}'`;
}

const GPU_QUERY = 'nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits';
const GPU_INFO = 'nvidia-smi --query-gpu=name,driver_version --format=csv,noheader';
const GPU_APPS = 'nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader,nounits';

/**
 * Linux and macOS, read by `sh -s` from stdin (so the login shell, fish or zsh, never parses it). Sections start with
 * "@name"; each tool's failure only leaves its section empty.
 */
export function unixScript(root: string, runnerPath: string[] | null = null): string {
  const r = shPath(root);
  // sccache as the workspace runner finds it (its PATH), or as this machine's agents do (the server's PATH).
  const probe = runnerPath ? `PATH=${runnerPath.map(shPath).join(':')}; ` : '';
  return [
    `R=${r}; [ -d "$R" ] || R="$HOME"`,
    "echo @os; uname 2>/dev/null",
    'if [ "$(uname)" = Darwin ]; then',
    '  echo @load; sysctl -n vm.loadavg 2>/dev/null',
    '  echo @cpus; sysctl -n hw.ncpu 2>/dev/null',
    "  echo @topcpu; top -l 2 -n 0 -s 1 2>/dev/null | grep 'CPU usage' | tail -1",
    '  echo @memsize; sysctl -n hw.memsize 2>/dev/null',
    '  echo @vmstat; vm_stat 2>/dev/null',
    '  echo @chip; sysctl -n machdep.cpu.brand_string 2>/dev/null; sw_vers -productVersion 2>/dev/null',
    'else',
    '  echo @load; cat /proc/loadavg 2>/dev/null',
    '  echo @cpus; nproc 2>/dev/null',
    '  echo @stat; head -1 /proc/stat 2>/dev/null; sleep 0.5; head -1 /proc/stat 2>/dev/null',
    "  echo @meminfo; grep -E '^(MemTotal|MemAvailable):' /proc/meminfo 2>/dev/null",
    'fi',
    'echo @disk; df -Pk "$R" 2>/dev/null | tail -1',
    `echo @gpu; command -v nvidia-smi >/dev/null 2>&1 && ${GPU_QUERY} 2>/dev/null`,
    `echo @gpuapps; command -v nvidia-smi >/dev/null 2>&1 && ${GPU_APPS} 2>/dev/null`,
    `echo @gpuinfo; command -v nvidia-smi >/dev/null 2>&1 && ${GPU_INFO} 2>/dev/null | head -1`,
    `echo @sccache; (${probe}command -v sccache 2>/dev/null)`,
    'true',
  ].join('\n');
}

/** Windows: one PowerShell call (CIM counters), sent as -EncodedCommand so no shell quoting is involved. */
export function windowsScript(root: string): string {
  const drive = /^[A-Za-z]:/.test(root.trim()) ? root.trim().slice(0, 2).toUpperCase() : '$env:SystemDrive';
  const ps = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    '"@os"; "Windows"',
    '"@cpu"; (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average',
    '"@cpus"; [Environment]::ProcessorCount',
    '$os = Get-CimInstance Win32_OperatingSystem',
    '"@mem"; "$($os.TotalVisibleMemorySize) $($os.FreePhysicalMemory)"',
    drive.startsWith('$') ? '$drv = $env:SystemDrive' : `$drv = '${drive}'`,
    '$d = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID=\'$drv\'"',
    '"@disk"; "$($d.Size) $($d.FreeSpace)"',
    `"@gpu"; if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) { ${GPU_QUERY} }`,
    `"@gpuapps"; if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) { ${GPU_APPS} }`,
    `"@gpuinfo"; if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) { ${GPU_INFO} }`,
    '"@sccache"; (Get-Command sccache -ErrorAction SilentlyContinue).Source',
  ].join('; ');
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(ps, 'utf16le').toString('base64')}`;
}

/** The output split into its "@name" sections. */
function sections(out: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  let cur = '';
  for (const raw of out.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    const head = /^@(\w+)$/.exec(line);
    if (head) {
      cur = head[1];
      map.set(cur, []);
    } else if (cur && line) map.get(cur)!.push(line);
  }
  return map;
}

const num = (s: string | undefined) => {
  const n = Number(String(s ?? '').trim());
  return Number.isFinite(n) && String(s ?? '').trim() !== '' ? n : null;
};
const pct = (n: number | null) => (n == null ? null : Math.max(0, Math.min(100, Math.round(n))));
const used = (u: number | null, t: number | null): Used | null => (u != null && t != null && t > 0 ? { used: Math.max(0, u), total: t } : null);

/** nvidia-smi CSV lines "util, used MiB, total MiB" (no units). */
function parseGpus(lines: string[] | undefined): Gpu[] {
  return (lines ?? [])
    .map((l) => l.split(',').map((x) => x.trim()))
    .filter((p) => p.length >= 3 && p.some((x) => /^\d/.test(x)))
    .map(([u, m, t]) => ({ util: pct(num(u)), mem: used(num(m) == null ? null : num(m)! * 1048576, num(t) == null ? null : num(t)! * 1048576) }));
}

/** nvidia-smi compute-apps CSV lines "pid, name, used MiB"; the name is the program's base name. */
export function parseGpuProcs(lines: string[] | undefined): GpuProc[] {
  return (lines ?? [])
    .map((l) => l.split(",").map((x) => x.trim()))
    .filter((p) => p.length >= 2 && /^\d+$/.test(p[0]))
    .map(([pid, name, mem]) => ({ pid: Number(pid), name: (name.split(/[\\/]/).pop() || name).slice(0, 60), mem: num(mem) }));
}

/** nvidia-smi "name, driver" (first GPU), else macOS's chip and OS version; null when neither. */
function parseGpuInfo(s: Map<string, string[]>): GpuInfo | null {
  const nv = s.get('gpuinfo')?.[0]?.split(',').map((x) => x.trim());
  if (nv && nv.length >= 2 && nv[0] && nv[1]) return { name: nv[0].slice(0, 80), driver: nv[1].slice(0, 40) };
  const chip = s.get('chip');
  if (chip?.length) return { name: chip[0].slice(0, 80), driver: chip[1] ? `macOS ${chip[1].slice(0, 20)}` : '' };
  return null;
}

/** `df -Pk` data line: filesystem, 1K-blocks, used, available, capacity, mount. */
function parseDf(lines: string[] | undefined): Used | null {
  const p = (lines ?? []).at(-1)?.split(/\s+/);
  if (!p || p.length < 4) return null;
  const total = num(p[1]);
  const usedK = num(p[2]);
  const avail = num(p[3]);
  // used + available, like df's own percentage (reserved blocks are not the user's).
  return total == null || usedK == null ? null : used(usedK * 1024, ((avail != null ? usedK + avail : total) || total) * 1024);
}

/** CPU busy % between two /proc/stat "cpu" lines. */
function procStatCpu(lines: string[] | undefined): number | null {
  const rows = (lines ?? []).filter((l) => /^cpu\s/.test(l)).map((l) => l.split(/\s+/).slice(1).map(Number));
  if (rows.length < 2 || rows.some((r) => r.length < 4 || r.some((n) => !Number.isFinite(n)))) return null;
  const [a, b] = rows;
  const idle = (r: number[]) => r[3] + (r[4] ?? 0);
  const total = (r: number[]) => r.reduce((s, n) => s + n, 0);
  const dt = total(b) - total(a);
  return dt > 0 ? pct(((dt - (idle(b) - idle(a))) / dt) * 100) : null;
}

export function parseUnixStats(out: string): HostStats {
  const s = sections(out);
  const loadLine = s.get('load')?.[0] ?? '';
  const lm = loadLine.replace(/[{}]/g, '').trim().match(/^([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
  const load = lm ? `${lm[1]} ${lm[2]} ${lm[3]}` : '';
  const cpus = num(s.get('cpus')?.[0]);
  let cpu: number | null = procStatCpu(s.get('stat'));
  let mem: Used | null = null;
  if (s.has('meminfo')) {
    const kb = (k: string) => num(s.get('meminfo')!.find((l) => l.startsWith(`${k}:`))?.match(/(\d+)/)?.[1]);
    const total = kb('MemTotal');
    const avail = kb('MemAvailable');
    mem = total != null && avail != null ? used((total - avail) * 1024, total * 1024) : null;
  }
  if (s.has('topcpu')) {
    // "CPU usage: 7.14% user, 10.71% sys, 82.14% idle"
    const idle = num(s.get('topcpu')?.[0]?.match(/([\d.]+)%\s*idle/)?.[1]);
    cpu = idle == null ? null : pct(100 - idle);
  }
  if (s.has('memsize')) {
    const total = num(s.get('memsize')?.[0]);
    const vm = s.get('vmstat') ?? [];
    const page = num(vm[0]?.match(/page size of (\d+) bytes/)?.[1]) ?? 4096;
    const pages = (k: string) => num(vm.find((l) => l.startsWith(k))?.match(/:\s*(\d+)/)?.[1]);
    // In use: what Activity Monitor calls App memory + wired + compressed (active + wired + compressor-occupied pages).
    const parts = [pages('Pages active'), pages('Pages wired down'), pages('Pages occupied by compressor')];
    mem = total != null && parts.every((p) => p != null) ? used((parts as number[]).reduce((a, b) => a + b, 0) * page, total) : null;
  }
  return { ...EMPTY, cpu, load, cpus, mem, disk: parseDf(s.get('disk')), gpus: parseGpus(s.get('gpu')), gpu_procs: parseGpuProcs(s.get('gpuapps')), gpu_info: parseGpuInfo(s), sccache: sccacheOf(s) };
}

/** The sccache section: its path, '' when the section is there but empty, null when the collector did not look. */
const sccacheOf = (s: Map<string, string[]>): string | null => (s.has('sccache') ? (s.get('sccache')![0] ?? '') : null);

export function parseWindowsStats(out: string): HostStats {
  const s = sections(out);
  const memP = (s.get('mem')?.[0] ?? '').split(/\s+/).map((x) => num(x));
  const diskP = (s.get('disk')?.[0] ?? '').split(/\s+/).map((x) => num(x));
  const mem = memP.length >= 2 && memP[0] != null && memP[1] != null ? used((memP[0] - memP[1]) * 1024, memP[0] * 1024) : null;
  const disk = diskP.length >= 2 && diskP[0] != null && diskP[1] != null ? used(diskP[0] - diskP[1], diskP[0]) : null;
  return { ...EMPTY, cpu: pct(num(s.get('cpu')?.[0])), cpus: num(s.get('cpus')?.[0]), mem, disk, gpus: parseGpus(s.get('gpu')), gpu_procs: parseGpuProcs(s.get('gpuapps')), gpu_info: parseGpuInfo(s), sccache: sccacheOf(s) };
}

/**
 * OpenSSH's notices that are not errors: the post-quantum key exchange warning (and its follow-up lines) and "Permanently
 * added … to the list of known hosts", and the process-id line Helm's remote commands print first (hostwork.ts). Removed from outputs before they are parsed or shown.
 */
const SSH_NOISE = /^\s*(\*\* (WARNING: connection is not using a post-quantum|This session may be vulnerable|The server may need to be upgraded)|\*\* .*openssh\.com\/pq\.html|warning: permanently added|HELM-PID \d+\r?$)/i;
export function stripSshNoise(text: string): string {
  return text
    .split('\n')
    .filter((l) => !SSH_NOISE.test(l))
    .join('\n');
}

/** cmd.exe or PowerShell answering a Unix command: the login shell is Windows. */
const WINDOWS_SHELL = /is not recognized as an internal or external command|The term '[^']*' is not recognized as (the )?name of a cmdlet|^Microsoft Windows \[Version/im;

/**
 * The platform a collector's answer shows, or null when it does not tell: the "@os" section (uname on Unix, "Windows"
 * from the PowerShell collector), or cmd.exe/PowerShell's own error for a command it does not know.
 */
export function detectPlatform(out: string, err = ''): 'linux' | 'macos' | 'windows' | null {
  const os = sections(stripSshNoise(out)).get('os')?.[0] ?? '';
  if (/^windows/i.test(os) || /^(MINGW|MSYS|CYGWIN)/i.test(os)) return 'windows';
  if (/^darwin/i.test(os)) return 'macos';
  if (os) return 'linux';
  return WINDOWS_SHELL.test(stripSshNoise(`${out}\n${err}`)) ? 'windows' : null;
}
