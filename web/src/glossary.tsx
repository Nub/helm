import { useEffect, useMemo, useState } from 'react';
import { api, useLive } from './api';
import type { ProjectState, Term, TermDetail } from './api';
import { Empty, Icon, Markdown, Sheet, ago, href, useAction } from './ui';

/**
 * The project glossary (server/glossary.ts): its agreed terms, each with one preferred name, a short meaning, an acronym
 * and other wordings. The page lists them (searchable), and adds, edits, merges and removes them; a term reference
 * ([[term_…]]) opens the term's card in a sheet (TermCardHost) wherever it is shown.
 */

const ID = /^[a-z]+_[0-9a-f]{10}$/;

function Links({ links }: { links: string[] }) {
  if (!links.length) return null;
  return (
    <div className="term-links">
      {links.map((l) =>
        ID.test(l) ? (
          <Markdown key={l} text={`[[${l}]]`} className="term-link" />
        ) : /^https?:\/\//.test(l) ? (
          <a key={l} href={l} target="_blank" rel="noreferrer">
            {l}
          </a>
        ) : (
          <code key={l}>{l}</code>
        ),
      )}
    </div>
  );
}

/** A term's card: meaning, other wordings, links and, when asked, who changed it and where. */
export function TermCard({ t, history }: { t: Term; history?: TermDetail['history'] }) {
  return (
    <div className="term-card">
      <p className="term-meaning">{t.meaning}</p>
      {t.aliases.length > 0 && (
        <p className="small term-aliases">
          <span className="muted">Also </span>
          {t.aliases.map((a, i) => (
            <span key={a}>
              {i > 0 && ', '}
              <span className="term-alias">{a}</span>
            </span>
          ))}
        </p>
      )}
      <Links links={t.links} />
      {history && history.length > 0 && (
        <ul className="term-history small muted">
          {history.slice(0, 5).map((h, i) => (
            <li key={i}>
              {h.who} {h.action}
              {h.detail && h.action !== 'created' && h.action !== 'proposed' ? `: ${h.detail}` : ''} · {ago(h.ts)}
              {h.thread_id && (
                <>
                  {' · '}
                  <Markdown text={`[[${h.thread_id}]]`} className="term-thread" />
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const TermName = ({ t }: { t: Term }) => (
  <span className="term-name">
    <strong>{t.name}</strong>
    {t.acronym && <span className="term-acr">{t.acronym}</span>}
    {t.proposed && <span className="term-proposed">Proposed</span>}
  </span>
);

/** The Glossary page (#/p/<id>/glossary[/<term id>]): the term named in the route opens expanded. */
export function GlossaryPage({ s, focus }: { s: ProjectState; focus?: string }) {
  const pid = s.project.id;
  const { data, error } = useLive<{ terms: Term[] }>(`/api/projects/${pid}/terms`, (m) => m.type === 'project' && m.projectId === pid);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(focus ?? null);
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    if (!focus) return;
    setOpen(focus);
    requestAnimationFrame(() => document.getElementById(`term-${focus}`)?.scrollIntoView({ block: 'center' }));
  }, [focus, !!data]);
  const terms = data?.terms ?? [];
  const shown = useMemo(() => {
    const w = q.trim().toLowerCase();
    const list = [...terms].sort((a, b) => Number(b.proposed) - Number(a.proposed) || a.name.localeCompare(b.name));
    if (!w) return list;
    return list.filter((t) => [t.name, t.acronym, ...t.aliases, t.meaning].some((x) => x.toLowerCase().includes(w)));
  }, [terms, q]);
  if (error && !data) return <Empty title="Could not load the glossary">{error}</Empty>;
  if (!data) return <div className="loading">Loading…</div>;

  return (
    <section className="glossary-page">
      <div className="glossary-head">
        <h1 className="page-title">Glossary</h1>
        {!adding && (
          <button className="btn small" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} /> Add
          </button>
        )}
      </div>
      {adding && <TermEditor pid={pid} onDone={() => setAdding(false)} />}
      {terms.length > 4 && <input type="search" className="glossary-find" placeholder="Search terms" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search terms" />}
      {!terms.length && !adding ? (
        <Empty title="No terms yet">The director adds the project's terms as they come up; you can add one too.</Empty>
      ) : (
        <ul className="term-list">
          {shown.map((t) => (
            <TermRow key={t.id} t={t} terms={terms} open={open === t.id} onToggle={() => setOpen(open === t.id ? null : t.id)} />
          ))}
          {!shown.length && <li className="muted small">No term matches "{q}".</li>}
        </ul>
      )}
    </section>
  );
}

function TermRow({ t, terms, open, onToggle }: { t: Term; terms: Term[]; open: boolean; onToggle: () => void }) {
  const [mode, setMode] = useState<'view' | 'edit' | 'merge'>('view');
  const { data } = useLive<{ term: TermDetail }>(open ? `/api/terms/${t.id}` : null, (m) => m.type === 'project' && m.projectId === t.project_id);
  const { busy, error, run } = useAction();
  if (open && mode === 'edit') return <li id={`term-${t.id}`} className="term-row editing"><TermEditor pid={t.project_id} term={t} onDone={() => setMode('view')} /></li>;
  return (
    <li id={`term-${t.id}`} className={`term-row ${open ? 'open' : ''}`}>
      <button className="term-row-head" aria-expanded={open} onClick={onToggle}>
        <TermName t={t} />
        {!open && <span className="term-line small">{t.meaning}</span>}
      </button>
      {open && (
        <>
          <TermCard t={data?.term ?? t} history={data?.term.history} />
          {mode === 'merge' ? (
            <MergeForm t={t} terms={terms} onDone={() => setMode('view')} />
          ) : (
            <div className="term-actions">
              {t.proposed && (
                <button className="btn small" disabled={busy} onClick={() => run(() => api(`/api/terms/${t.id}`, { method: 'PATCH', body: { proposed: false } }))}>
                  Accept
                </button>
              )}
              <button className="btn small quiet" onClick={() => setMode('edit')}>
                Edit
              </button>
              {terms.length > 1 && (
                <button className="btn small quiet" onClick={() => setMode('merge')}>
                  Merge…
                </button>
              )}
              <button
                className="btn small quiet danger"
                disabled={busy}
                onClick={() => confirm(`Remove "${t.name}" from the glossary?`) && run(() => api(`/api/terms/${t.id}`, { method: 'DELETE' }))}
              >
                Remove
              </button>
            </div>
          )}
          {error && <p className="error-text">{error}</p>}
        </>
      )}
    </li>
  );
}

/** Merge another term into this one: its name, acronym and aliases become this term's aliases. */
function MergeForm({ t, terms, onDone }: { t: Term; terms: Term[]; onDone: () => void }) {
  const [from, setFrom] = useState('');
  const { busy, error, run } = useAction();
  const others = terms.filter((x) => x.id !== t.id).sort((a, b) => a.name.localeCompare(b.name));
  const other = others.find((x) => x.id === from);
  return (
    <div className="card form term-merge">
      <label>
        Merge into “{t.name}”
        <select value={from} onChange={(e) => setFrom(e.target.value)}>
          <option value="">Choose a term…</option>
          {others.map((x) => (
            <option key={x.id} value={x.id}>
              {x.name}
              {x.acronym ? ` (${x.acronym})` : ''}
            </option>
          ))}
        </select>
      </label>
      {other && <p className="small muted">“{other.name}” and its wordings become aliases of “{t.name}”; links to it open “{t.name}”.</p>}
      <div className="row">
        <button className="btn small primary" disabled={!from || busy} onClick={async () => (await run(() => api(`/api/terms/${t.id}/merge`, { body: { from } }))) && onDone()}>
          Merge
        </button>
        <button className="btn small quiet" onClick={onDone}>
          Cancel
        </button>
      </div>
      {error && <p className="error-text">{error}</p>}
    </div>
  );
}

const list = (s: string, sep: RegExp) => s.split(sep).map((x) => x.trim()).filter(Boolean);

function TermEditor({ pid, term, onDone }: { pid: string; term?: Term; onDone: () => void }) {
  const [name, setName] = useState(term?.name ?? '');
  const [acronym, setAcronym] = useState(term?.acronym ?? '');
  const [meaning, setMeaning] = useState(term?.meaning ?? '');
  const [aliases, setAliases] = useState(term?.aliases.join(', ') ?? '');
  const [links, setLinks] = useState(term?.links.join('\n') ?? '');
  const { busy, error, run } = useAction();
  const save = async () => {
    const body = { name, acronym, meaning, aliases: list(aliases, /[,\n]/), links: list(links, /\n/) };
    const ok = await run(() => (term ? api(`/api/terms/${term.id}`, { method: 'PATCH', body }) : api(`/api/projects/${pid}/terms`, { body })));
    if (ok) onDone();
  };
  return (
    <div className="card form term-editor">
      <div className="term-editor-row">
        <label className="grow">
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoFocus={!term} />
        </label>
        <label className="term-acr-input">
          Acronym
          <input value={acronym} onChange={(e) => setAcronym(e.target.value)} maxLength={16} />
        </label>
      </div>
      <label>
        Meaning
        <textarea rows={3} value={meaning} onChange={(e) => setMeaning(e.target.value)} maxLength={400} placeholder="One or two sentences" />
      </label>
      <label>
        Also called
        <input value={aliases} onChange={(e) => setAliases(e.target.value)} placeholder="Other wordings, separated by commas" />
      </label>
      <label>
        Links
        <textarea rows={2} value={links} onChange={(e) => setLinks(e.target.value)} placeholder="Spec entry ids, files or items, one per line" />
      </label>
      <div className="row">
        <button className="btn small primary" disabled={busy || !name.trim() || !meaning.trim()} onClick={save}>
          {term ? 'Save' : 'Add term'}
        </button>
        <button className="btn small quiet" onClick={onDone}>
          Cancel
        </button>
      </div>
      {error && <p className="error-text">{error}</p>}
    </div>
  );
}

/**
 * Tapping a term reference anywhere opens its card in a sheet instead of leaving the page. A modified click (new tab)
 * and the Glossary link in the sheet still go to the page.
 */
export function TermCardHost() {
  const [id, setId] = useState<string | null>(null);
  const [term, setTerm] = useState<TermDetail | null | undefined>(undefined);
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.('a.ref-term');
      const m = a && /\/glossary\/(term_[0-9a-f]{10})$/.exec(decodeURIComponent(a.getAttribute('href') ?? ''));
      if (!m) return;
      e.preventDefault();
      setTerm(undefined);
      setId(m[1]);
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, []);
  useEffect(() => {
    if (!id) return;
    let live = true;
    api<{ term: TermDetail }>(`/api/terms/${id}`)
      .then((r) => live && setTerm(r.term))
      .catch(() => live && setTerm(null));
    return () => {
      live = false;
    };
  }, [id]);
  if (!id) return null;
  const close = () => setId(null);
  return (
    <Sheet title={term ? term.name : 'Term'} onClose={close} swipeDown className="term-sheet">
      {term === undefined ? (
        <div className="loading">Loading…</div>
      ) : term === null ? (
        <p className="muted">This term is no longer in the glossary.</p>
      ) : (
        <>
          <TermName t={term} />
          <TermCard t={term} history={term.history} />
          <p className="small term-open">
            <a href={href('p', term.project_id, 'glossary', term.id)} onClick={close}>
              Open in the Glossary
            </a>
          </p>
        </>
      )}
    </Sheet>
  );
}
