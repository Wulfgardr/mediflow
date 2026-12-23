export const workspaceDestinationHrefs = [
  '/?area=turno',
  '/?area=incarico',
  '/da-decidere',
  '/settings',
] as const;

const areaDestination = new Map<string, (typeof workspaceDestinationHrefs)[number]>([
  ['turno', '/?area=turno'],
  ['diario', '/?area=turno'],
  ['incarico', '/?area=incarico'],
  ['scheda', '/?area=incarico'],
  ['revisione', '/?area=incarico'],
  ['handoff', '/?area=incarico'],
  ['repertori', '/settings'],
  ['governance', '/settings'],
]);

export function currentWorkspaceDestination(pathname: string, area: string | null): string | null {
  const path = pathname.split(/[?#]/, 1)[0].replace(/\/+$/, '') || '/';
  const within = (root: string) => path === root || path.startsWith(`${root}/`);
  if (path === '/' || path === '/diary') {
    const currentArea = path === '/diary' ? 'diario' : area;
    return currentArea ? (areaDestination.get(currentArea) ?? null) : null;
  }
  if (within('/patients') || within('/scales')) return '/?area=incarico';
  if (within('/da-decidere')) return '/da-decidere';
  if (within('/settings') || within('/analytics')) return '/settings';
  return null;
}

const patientCollectionRoutes = new Set(['import', 'new']);

export function openPatientRecordId(pathname: string): string | null {
  const id = pathname.match(/^\/patients\/([^/?#]+)\//)?.[1] ?? null;
  return id && !patientCollectionRoutes.has(id) ? id : null;
}
