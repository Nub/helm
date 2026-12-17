import { memo } from 'react';
import type { MapBox, MapEntry, MapRegion, MapSince, MapTile, ProjectMap } from './api';
import { PreviewThumb, hasThumb } from './preview';
import { ago } from './ui';

/**
 * The Project map, Home's Map view (server/map.ts): Spec sections as regions, entries as cards, tasks as live
 * tiles under them, and the arrows between any two items. ideas.tsx (MapCanvas) owns the canvas, its gestures and the bar; this file
 * draws the map's pieces in canvas units.
 */

export const SINCE_LABEL: Record<MapSince, string> = { '1d': 'Today', '7d': '7 days', all: 'All' };

const at = (b: MapBox) => ({ left: b.x, top: b.y, width: b.w, height: b.h });

export const RegionBox = memo(function RegionBox({ r }: { r: MapRegion }) {
  return (
    <div className="map-region" style={at(r)}>
      <span className="map-region-name">{r.title}</span>
    </div>
  );
});

export const EntryCard = memo(function EntryCard({ e, sel, lifted }: { e: MapEntry; sel: boolean; lifted: boolean }) {
  const finished = e.status === 'done';
  return (
    <div data-entry={e.id} className={`map-entry${sel ? ' sel' : ''}${lifted ? ' lifted' : ''}${finished ? ' finished' : ''}`} style={at(e)}>
      <b>{e.title}</b>
      {e.summary && <span>{e.summary}</span>}
    </div>
  );
});

export const TileCard = memo(function TileCard({ t, sel, lifted }: { t: MapTile; sel: boolean; lifted: boolean }) {
  const done = t.state === 'done';
  const shot = hasThumb(t.thumb) ? t.thumb : null;
  const line = done ? `✓ done ${t.done_at ? ago(t.done_at) : ''}` : t.now;
  const { total, ticked } = t.done_when;
  return (
    <div
      data-tile={t.id}
      className={`map-tile tone-${t.tone} state-${t.state}${done ? ' done' : ''}${t.recent ? ' recent' : ''}${shot ? ' shot' : ''}${sel ? ' sel' : ''}${lifted ? ' lifted' : ''}`}
      style={at(t)}
    >
      {shot && (
        <div className="map-tile-bg" onErrorCapture={(e) => ((e.currentTarget as HTMLElement).style.display = "none")}>
          <PreviewThumb p={shot} />
        </div>
      )}
      <div className="map-tile-text">
        <b>{t.title}</b>
        <span className="map-tile-now">{line}</span>
      </div>
      {total > 0 && (
        <div className="map-tile-bar" aria-label={`${ticked} of ${total} done`}>
          {Array.from({ length: total }, (_, i) => (
            <i key={i} className={i < ticked ? 'on' : ''} />
          ))}
        </div>
      )}
    </div>
  );
});

/** Where the line from b's centre toward p leaves b. */
function edge(b: MapBox, p: { x: number; y: number }) {
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  const dx = p.x - cx;
  const dy = p.y - cy;
  const t = Math.min(dx ? b.w / 2 / Math.abs(dx) : Infinity, dy ? b.h / 2 / Math.abs(dy) : Infinity, 1);
  return { x: cx + dx * t, y: cy + dy * t };
}

/** The arrows the user drew (solid, with a head), the links frames made (dashed), and each entry's rail to its tiles. */
export const Arrows = memo(function Arrows({
  boxes,
  arrows,
  links,
  rails,
  sel,
}: {
  boxes: Map<string, MapBox>;
  arrows: ProjectMap['arrows'];
  links: ProjectMap['links'];
  rails: { x: number; y1: number; y2: number }[];
  sel: string | null;
}) {
  const seg = (a: MapBox, b: MapBox) => {
    const p = edge(a, { x: b.x + b.w / 2, y: b.y + b.h / 2 });
    const q = edge(b, { x: a.x + a.w / 2, y: a.y + a.h / 2 });
    return `M${p.x},${p.y} L${q.x},${q.y}`;
  };
  return (
    <svg className="map-arrows" width="1" height="1">
      <defs>
        <marker id="map-head" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" />
        </marker>
      </defs>
      {rails.map((r, i) => (
        <path key={`r${i}`} className="map-rail" d={`M${r.x},${r.y1} L${r.x},${r.y2}`} />
      ))}
      {links.map((l) => {
        const a = boxes.get(l.from);
        const b = boxes.get(l.to);
        return a && b ? <path key={`${l.from}-${l.to}`} className="map-link" d={seg(a, b)} /> : null;
      })}
      {arrows.map((ar) => {
        const a = boxes.get(ar.from);
        const b = boxes.get(ar.to);
        if (!a || !b) return null;
        const d = seg(a, b);
        return (
          <g key={ar.id} className={`map-arrow${sel === ar.id ? ' sel' : ''}`}>
            <path d={d} markerEnd="url(#map-head)" />
            <path className="map-arrow-hit" data-arrow={ar.id} d={d} />
          </g>
        );
      })}
    </svg>
  );
});
