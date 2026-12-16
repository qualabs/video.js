import { formatDecimal } from '@videojs/utils/number';
import { isNil, isUndefined } from '@videojs/utils/predicate';

import type { PlayaDebugRow } from './playa-catalog-view';
import type { PlayaCatalog, PlayaStatsState } from './playa-stats';
import type { PlayaCatalogTrack, PlayaInfo, PlayaSession } from './playa-summary';

export interface PlayaMediaStats {
  bytesLoaded: number | undefined;
  bandwidthEstimate: number | undefined;
  liveLatency: number | undefined;
  targetLiveLatency: number | undefined;
}

export function toPlayaDiagnostics({
  playaInfo,
  playaSession,
  playaCatalog,
}: Pick<PlayaStatsState, 'playaInfo' | 'playaSession' | 'playaCatalog'>): PlayaDebugRow[] {
  const { url, namespace, draft, transport, state, close } = playaSession;
  const rows: PlayaDebugRow[] = [];

  if (url) rows.push({ id: 'relay', label: 'Relay', value: formatRelay(url), copy: true });

  if (namespace) rows.push({ id: 'namespace', label: 'Namespace', value: namespace, copy: true });

  if (!isNil(draft)) rows.push({ id: 'draft', label: 'Draft', value: `draft-${draft}` });

  if (transport) rows.push({ id: 'transport', label: 'Transport', value: formatTransport(transport) });

  if (state) rows.push({ id: 'session', label: 'Session', value: withError(state, close?.code, close?.reason) });

  if (playaInfo) {
    rows.push(
      { id: 'playa', label: 'Playa', value: formatPlaya(playaInfo) },
      { id: 'player', label: 'Player', value: `${playaInfo.state} · ${playaInfo.readyStateLabel}` },
      { id: 'support', label: 'Support', value: formatSupport(playaInfo.support) }
    );
  }

  if (playaCatalog) {
    const { tracks, subscriptions } = playaCatalog;
    const refused = subscriptions.filter(({ status }) => status === 'failed');
    const active = `${subscriptions.length - refused.length} active`;

    rows.push(
      { id: 'catalog', label: 'Catalog', value: formatCatalog(tracks) },
      {
        id: 'subscriptions',
        label: 'Subscriptions',
        value: refused.length ? `${active} · ${refused.length} refused` : active,
      },
      ...refused.map(({ trackName, errorCode, reason }) => ({
        id: `refused:${trackName}`,
        label: 'Refused',
        value: withError(trackName, errorCode, reason),
      }))
    );
  }

  return rows;
}

/**
 * The figures a stats panel's built-in rows would label wrongly: both latencies compare the publisher's clock with the
 * viewer's, the target shows only beside a live latency, and Playa's canvas frame counts are not decoded output.
 */
export function toPlayaFigureDiagnostics({
  playaInfo,
  playaStats,
  playaCatalog,
}: Pick<PlayaStatsState, 'playaInfo' | 'playaStats' | 'playaCatalog'>): PlayaDebugRow[] {
  const captureAgeMs = playaStats.latest?.captureTimestampAgeMs;
  const encodeToPresentationMs = playaStats.latest?.encodeToPresentationMs;
  const targetLatencyMs = findVideoTrack(playaCatalog)?.targetLatency;
  const rows: PlayaDebugRow[] = [];

  if (!isUndefined(captureAgeMs)) {
    rows.push({ id: 'capture-age', label: 'Capture age', value: `${formatSeconds(captureAgeMs)} (unsynced clocks)` });
  }

  if (!isUndefined(encodeToPresentationMs)) {
    rows.push({
      id: 'encode-to-presentation',
      label: 'Encode to presentation',
      value: `${formatSeconds(encodeToPresentationMs)} (unsynced clocks)`,
    });
  }

  if (targetLatencyMs) {
    rows.push({ id: 'target-latency', label: 'Target latency', value: formatSeconds(targetLatencyMs) });
  }

  if (playaInfo?.activeMediaType === 'canvas') {
    rows.push({ id: 'frame-counts', label: 'Frame counts', value: 'decode commands, not output' });
  }

  return rows;
}

export function toPlayaMediaStats({
  playaStats,
  playaCatalog,
}: Pick<PlayaStatsState, 'playaStats' | 'playaCatalog'>): PlayaMediaStats {
  const { latest } = playaStats;
  const captureAgeMs = latest?.captureTimestampAgeMs;
  const targetLatencyMs = findVideoTrack(playaCatalog)?.targetLatency;

  return {
    bytesLoaded: latest?.bytesReceived,
    bandwidthEstimate: undefined,
    liveLatency: isUndefined(captureAgeMs) ? undefined : captureAgeMs / 1000,
    targetLiveLatency: isUndefined(targetLatencyMs) ? undefined : targetLatencyMs / 1000,
  };
}

function formatSeconds(ms: number): string {
  return `${formatDecimal(ms / 1000, 2)} s`;
}

function formatRelay(url: string): string {
  if (!URL.canParse(url)) return url;

  const { protocol, host, pathname } = new URL(url);

  return `${protocol}//${host}${pathname}`;
}

function formatTransport({ kind, protocol }: NonNullable<PlayaSession['transport']>): string {
  return protocol ? `${kind} · ${protocol}` : kind;
}

function withError(value: string, code: number | string | undefined, reason: string | undefined): string {
  const error = [isUndefined(code) ? '' : String(code), reason].filter(Boolean).join(': ');

  return error ? `${value} (${error})` : value;
}

function formatPlaya({ version, activeMediaType }: PlayaInfo): string {
  switch (activeMediaType) {
    case 'video':
      return `${version} · MSE (<video>)`;
    case 'canvas':
      return `${version} · WebCodecs (<canvas>)`;
    default:
      return version;
  }
}

function formatSupport({ supported, transport, decoder, reason }: PlayaInfo['support']): string {
  if (supported) return `${transport} · ${decoder}`;

  return reason ? `Not supported: ${reason}` : 'Not supported';
}

function formatCatalog(tracks: PlayaCatalog['tracks']): string {
  const roles = new Map<string, number>();

  for (const { role } of tracks) {
    if (role) roles.set(role, (roles.get(role) ?? 0) + 1);
  }

  const count = `${tracks.length} ${tracks.length === 1 ? 'track' : 'tracks'}`;
  const byRole = [...roles].map(([role, total]) => `${total} ${role}`).join(', ');

  return byRole ? `${count} (${byRole})` : count;
}

function findVideoTrack(catalog: PlayaCatalog | null): PlayaCatalogTrack | undefined {
  if (!catalog) return undefined;

  const subscription = catalog.subscriptions.find(
    ({ status, mediaType }) => status === 'subscribed' && mediaType === 'video'
  );

  return subscription && catalog.tracks.find(({ name }) => name === subscription.trackName);
}
