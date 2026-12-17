/**
 * The message a published site posts to Helm's page to send a result back to its task (siteviewer.tsx; the server
 * side is server/sitesubmit.ts). Pure, so the checks are tested (web/test/sitesubmit.test.ts):
 *
 *   window.parent.postMessage({helm: 'submit', id, title, text, files: [{name, type, bytes}]}, '*')
 *   → {helm: 'submitted', id, ok, error?}         after the user sent or cancelled it
 *   window.parent.postMessage({helm: 'hello'}, '*')
 *   → {helm: 'ready', submit: true}
 *
 * bytes: an ArrayBuffer, a typed array or a Blob.
 */

export const SUBMIT_LIMITS = { files: 20, bytes: 25 * 1024 * 1024, title: 200, text: 20_000 };

export type SubmitFile = { name: string; type: string; size: number; blob: Blob };
export type Submission = { id: string; title: string; text: string; files: SubmitFile[] };

/**
 * Whether a message event comes from the site's own frame: its window, and the opaque origin a sandboxed site runs
 * in ("null"). A message from any other frame, window or origin (Helm's own pages included) is ignored.
 */
export function fromSiteFrame(e: { source: unknown; origin: string }, frame: { contentWindow: unknown } | null | undefined): boolean {
  const w = frame?.contentWindow;
  return !!w && e.source === w && e.origin === 'null';
}

/** Markup and programs a page must not hand over as files, whatever they are named. */
const REFUSED_TYPE = /^(text\/html|application\/xhtml|image\/svg|text\/javascript|application\/(x-)?javascript|application\/x-(msdownload|sh|executable))/i;
const REFUSED_NAME = /\.(html?|xhtml|svg|js|mjs|exe|bat|cmd|sh|ps1|msi|dll|app|jar)$/i;

const toBlob = (bytes: unknown, type: string): Blob | null => {
  if (bytes instanceof Blob) return bytes;
  if (bytes instanceof ArrayBuffer) return new Blob([bytes], { type });
  if (ArrayBuffer.isView(bytes)) return new Blob([new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength)], { type });
  if (typeof bytes === 'string') return new Blob([bytes], { type: type || 'text/plain' });
  return null;
};

/** A submit message checked and turned into files, or why it is refused (the page is told). */
export function parseSubmit(data: unknown): { ok: Submission } | { id: string; error: string } {
  const d = (data ?? {}) as Record<string, unknown>;
  const id = typeof d.id === 'string' || typeof d.id === 'number' ? String(d.id).slice(0, 100) : '';
  const fail = (error: string) => ({ id, error });
  const title = typeof d.title === 'string' ? d.title.trim().slice(0, SUBMIT_LIMITS.title) : '';
  const text = typeof d.text === 'string' ? d.text.trim() : '';
  if (text.length > SUBMIT_LIMITS.text) return fail(`text is over ${SUBMIT_LIMITS.text} characters`);
  const raw = d.files === undefined ? [] : d.files;
  if (!Array.isArray(raw)) return fail('files must be a list');
  if (raw.length > SUBMIT_LIMITS.files) return fail(`at most ${SUBMIT_LIMITS.files} files`);
  const files: SubmitFile[] = [];
  let total = 0;
  for (const [i, f] of raw.entries()) {
    const r = (f ?? {}) as Record<string, unknown>;
    const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 120) : `file-${i + 1}`;
    const type = typeof r.type === 'string' ? r.type : '';
    if (REFUSED_TYPE.test(type) || REFUSED_NAME.test(name)) return fail(`${name}: not an ordinary file type`);
    const blob = toBlob(r.bytes, type);
    if (!blob) return fail(`${name}: bytes must be an ArrayBuffer, a typed array or a Blob`);
    total += blob.size;
    if (total > SUBMIT_LIMITS.bytes) return fail(`at most ${SUBMIT_LIMITS.bytes / 1024 / 1024} MB in all`);
    files.push({ name, type: blob.type || type, size: blob.size, blob });
  }
  if (!title && !text && !files.length) return fail('nothing to send');
  return { ok: { id, title, text, files } };
}

/**
 * How long Send stays disabled after the sheet opens: a page can post its submit just as the user is about to tap
 * inside it, and the Send button must not appear under that finger (or take an Enter meant for the page).
 */
export const ARM_MS = 700;
export const sendArmed = (openedAt: number, at: number) => at - openedAt >= ARM_MS;
