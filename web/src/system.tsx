import { useEffect } from 'react';
import { useLive } from './api';
import type { ProjectSummary } from './api';
import { SectionPage, href, usePhone } from './ui';
import type { PageSection } from './ui';
import { DiskPage } from './disk';
import { lastProject } from './switcher';
import { lazyNamed, loadTelemetry, loadWatches } from './lazy';
import { HELM_ALIASES, updateAvailable, useHelmSections } from './update';
import type { VersionState } from './update';

const Loading = <div className="loading">Loading…</div>;
const TelemetryPage = lazyNamed<object>(loadTelemetry, 'TelemetryPage', Loading);
const WatchesPage = lazyNamed<{ pid: string }>(loadWatches, 'WatchesPage', Loading);

/**
 * System (#/system/<section>): every install-wide setting (Helm group: update, notifications, this device, accounts,
 * hosts, tools, search) and what is watched (Activity group: Telemetry, Disk, Watches), as sections shown one at a time
 * (ui.tsx SectionPage). Watches are a project's: the one in the link, else the last project opened, else the first.
 * Opens on Update when one is waiting or running. Old #/helm links land here (main.tsx).
 */
export function SystemPage({ v, access, section, project }: { v: VersionState; access?: string | null; section?: string; project?: string }) {
  const { data } = useLive<{ projects: ProjectSummary[] }>('/api/projects', (m) => m.type === 'projects');
  const phone = usePhone();
  const helm = useHelmSections(v, access);
  const list = (data?.projects ?? []).filter((p) => !p.archived);
  const pid = [project, lastProject()].find((id) => id && list.some((p) => p.id === id)) ?? list[0]?.id;
  const name = list.find((p) => p.id === pid)?.name;
  // A link naming a section after another page's alias (old timezone or install links).
  useEffect(() => {
    const to = section && HELM_ALIASES[section];
    if (to) location.replace(href('system', to));
  }, [section]);
  const sections: PageSection[] = [
    ...helm,
    { id: 'telemetry', title: 'Telemetry', group: 'Activity', body: <TelemetryPage /> },
    { id: 'disk', title: 'Disk', body: <DiskPage /> },
    ...(pid ? [{ id: 'watches', title: name ? `Watches · ${name}` : 'Watches', body: <WatchesPage key={pid} pid={pid} /> }] : []),
  ];
  const waiting = !!v.info?.busy || updateAvailable(v.info);
  const current = section && HELM_ALIASES[section] ? HELM_ALIASES[section] : section ?? (waiting && !phone ? 'update' : undefined);
  return <SectionPage title="System" base={['system']} sections={sections} current={current} className="system-page helm-page" />;
}
