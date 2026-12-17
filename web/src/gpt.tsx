import { useEffect, useState } from 'react';
import { api } from './api';
import { useAction } from './ui';
import { compactNumber } from './usage';
import { shortWhen } from './time';
import { copy } from './share';

// GPT through Codex on Helm's server (server/codex.ts): whether it is signed in with a ChatGPT plan, and the
// device-code sign-in, which works from the phone: Helm starts it and shows the link and the code.
type SignIn = { state: 'starting' | 'waiting' | 'done' | 'failed'; url: string; code: string; expiresAt: number; error: string };
type Gpt = { installed: boolean; signedIn: boolean; method: string | null; plan: string | null; email: string | null; ready: boolean; signIn: SignIn | null; command: string; builders?: { tokensWeek: number; limitedUntil: number | null } };

const planName = (p: string | null) => (p ? p.charAt(0).toUpperCase() + p.slice(1) : 'unknown');

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="btn small quiet"
      aria-label={label}
      onClick={async () => {
        if (await copy(text)) {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }
      }}
    >
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

export function GptSetup() {
  const [g, setG] = useState<Gpt | null>(null);
  const { busy, error, run } = useAction();
  const load = () => api<Gpt>('/api/gpt').then(setG, () => {});
  const waiting = g?.signIn?.state === 'waiting';
  // While a sign-in waits for the user, look every 3 s for it to finish.
  useEffect(() => {
    load();
    const t = setInterval(load, waiting ? 3000 : 60_000);
    return () => clearInterval(t);
  }, [waiting]);
  if (!g) return null;
  const state = !g.installed
    ? { text: 'GPT: not installed', cls: 'hs-offline' }
    : g.ready
      ? { text: `GPT: signed in, plan ${planName(g.plan)}`, cls: 'hs-online' }
      : g.signedIn
        ? { text: 'GPT: signed in without a ChatGPT plan', cls: 'hs-login' }
        : { text: 'GPT: not signed in', cls: 'hs-login' };
  const s = g.signIn;
  return (
    <>
      <h2 id="gpt">GPT</h2>
      <div className="card form gpt-setup">
        <span className={`host-state ${state.cls}`}>
          <span className="status-dot" />
          {state.text}
        </span>
        {g.ready && g.email && <span className="muted small">{g.email}</span>}
        <span className="muted small">Claude stays the default. Signed in with a ChatGPT plan, Helm can use GPT as a second model.</span>
        {g.ready && g.builders && (
          <span className="muted small">
            Builders on GPT: {compactNumber(g.builders.tokensWeek)} tokens this week{g.builders.limitedUntil ? ` · out of usage until ${shortWhen(g.builders.limitedUntil)}` : ''}. The builder model and the fallback are per project, in Setup › Settings.
          </span>
        )}
        {g.installed && !g.ready && !waiting && (
          <button className="btn" disabled={busy} onClick={() => run(async () => setG(await api<Gpt>('/api/gpt/signin', { method: 'POST' })))}>
            Sign in with ChatGPT
          </button>
        )}
        {waiting && s && (
          <>
            <ol className="gpt-steps">
              <li>
                Open{' '}
                <a href={s.url} target="_blank" rel="noreferrer">
                  {s.url.replace(/^https:\/\//, '')}
                </a>{' '}
                and sign in to ChatGPT.
              </li>
              <li>
                Enter the code <code className="gpt-code">{s.code}</code> <CopyButton text={s.code} label="Copy the code" />
              </li>
              <li>This page shows "signed in" once it is done. The code lasts 15 minutes.</li>
            </ol>
            <button className="btn small quiet" disabled={busy} onClick={() => run(async () => setG(await api<Gpt>('/api/gpt/signin', { method: 'DELETE' })))}>
              Cancel
            </button>
          </>
        )}
        {s?.state === 'failed' && <p className="error-text">{s.error}</p>}
        {g.installed && !g.ready && g.command && (
          <details className="small">
            <summary>From a terminal on Helm's machine instead</summary>
            <div className="account-signin">
              <div className="row">
                <code className="grow">{g.command}</code>
                <CopyButton text={g.command} label="Copy the command" />
              </div>
            </div>
          </details>
        )}
        {error && <p className="error-text">{error}</p>}
      </div>
    </>
  );
}
