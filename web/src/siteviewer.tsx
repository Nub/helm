import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from './api';
import { sizeLabel, uploadFiles } from './attachments';
import { ARM_MS, fromSiteFrame, parseSubmit, sendArmed } from './sitesubmit';
import type { Submission } from './sitesubmit';
import { Sheet } from './ui';

/**
 * A published site's frame (preview.tsx inline, viewer.tsx full screen). The site stays sandboxed with no session
 * (server/sitesweb.ts); what it can do is post a result to this page (sitesubmit.ts has the message shape). Helm then
 * always asks the user first: a sheet with the title, the text's first lines and the files, Send or Cancel. Only on
 * Send does this page upload the files and post the message on the preview's task (server/sitesubmit.ts), so a site
 * can never post as the user by itself. One sheet at a time across every site frame; a submit while one is open is
 * refused.
 */

export type SiteRef = { previewId: string; projectId: string; taskId?: string | null };
export const SITE_SANDBOX = 'allow-scripts allow-forms allow-popups allow-modals allow-pointer-lock allow-downloads allow-orientation-lock';
const ALLOW = 'fullscreen; autoplay; gamepad';

let sheetOpen = false;

type Reply = { helm: 'submitted'; id: string; ok: boolean; error?: string } | { helm: 'ready'; submit: true };

export function SiteFrame({ src, title, site }: { src: string; title: string; site: SiteRef }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [pending, setPending] = useState<{ sub: Submission; source: MessageEventSource } | null>(null);
  const mine = useRef(false);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!fromSiteFrame(e, frame.current) || !e.source) return;
      const d = e.data as Record<string, unknown> | null;
      if (!d || typeof d !== 'object' || typeof d.helm !== 'string') return;
      const reply = (r: Reply) => (e.source as Window).postMessage(r, '*');
      if (d.helm === 'hello') return reply({ helm: 'ready', submit: true });
      if (d.helm !== 'submit') return;
      const parsed = parseSubmit(d);
      if ('error' in parsed) return reply({ helm: 'submitted', id: parsed.id, ok: false, error: parsed.error });
      if (sheetOpen) return reply({ helm: 'submitted', id: parsed.ok.id, ok: false, error: 'busy: another send is waiting for the user' });
      sheetOpen = mine.current = true;
      setPending({ sub: parsed.ok, source: e.source });
    };
    addEventListener('message', onMessage);
    return () => {
      removeEventListener('message', onMessage);
      if (mine.current) sheetOpen = mine.current = false;
    };
  }, []);

  const done = (ok: boolean, error?: string) => {
    if (pending) (pending.source as Window).postMessage({ helm: 'submitted', id: pending.sub.id, ok, ...(error ? { error } : {}) } satisfies Reply, '*');
    sheetOpen = mine.current = false;
    setPending(null);
  };

  return (
    <>
      <iframe ref={frame} src={src} title={title} sandbox={SITE_SANDBOX} allow={ALLOW} />
      {pending && createPortal(<SubmitSheet sub={pending.sub} site={site} onDone={done} />, document.body)}
    </>
  );
}

function SubmitSheet({ sub, site, onDone }: { sub: Submission; site: SiteRef; onDone: (ok: boolean, error?: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  // No tap-through: Send stays disabled for ARM_MS after the sheet opens (sitesubmit.ts says why); Cancel is live at once.
  const [openedAt] = useState(() => Date.now());
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setArmed(true), ARM_MS);
    return () => clearTimeout(t);
  }, []);
  const total = sub.files.reduce((n, f) => n + f.size, 0);
  const where = site.taskId ? 'this task' : 'the director';
  const cancel = () => !busy && onDone(false, 'cancelled');
  const send = async () => {
    if (busy || !armed || !sendArmed(openedAt, Date.now())) return;
    setBusy(true);
    setError('');
    try {
      const ids: string[] = [];
      let sent = 0;
      for (const f of sub.files) {
        const [att] = await uploadFiles(site.projectId, [new File([f.blob], f.name, { type: f.type })], null, (p) => setProgress(total ? (sent + p * f.size) / total : 0));
        sent += f.size;
        ids.push(att.id);
      }
      await api(`/api/previews/${site.previewId}/site-submit`, { body: { title: sub.title, text: sub.text, attachments: ids } });
      onDone(true);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <Sheet title={`Send to ${where}?`} onClose={cancel} className="site-submit">
      <p className="small muted">The site asks to send this as your message. Nothing is sent until you tap Send.</p>
      {sub.title && <strong className="site-submit-title">{sub.title}</strong>}
      {sub.text && <p className="site-submit-text">{sub.text}</p>}
      {sub.files.length > 0 && (
        <ul className="site-submit-files">
          {sub.files.map((f, i) => (
            <li key={i}>
              <span className="one-line">{f.name}</span>
              <span className="muted small">{sizeLabel(f.size)}</span>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="error-text">{error}</p>}
      <div className="row site-submit-actions">
        {/* Focus leaves the site's frame: Escape then reaches this sheet, and an Enter meant for the page cancels instead of sending. */}
        <button className="btn quiet" disabled={busy} onClick={cancel} autoFocus>
          Cancel
        </button>
        <button className="btn primary" disabled={busy || !armed} onClick={send}>
          {busy ? (sub.files.length ? `Sending ${Math.round(progress * 100)}%` : 'Sending') : sub.files.length ? `Send with ${sub.files.length} file${sub.files.length === 1 ? '' : 's'}` : 'Send'}
        </button>
      </div>
    </Sheet>
  );
}
