import type { PlayerEventMap, SupportReport } from '@openmoq/player';
import type { OpenMoqAdapter } from '@videojs/openmoq-video';
import { isUndefined } from '@videojs/utils/predicate';

export type PlayaPlayer = NonNullable<OpenMoqAdapter['engine']>;

export type CatalogEvent = PlayerEventMap['catalog_received'] | PlayerEventMap['catalog_updated'];

type CatalogTrack = CatalogEvent['catalog']['tracks'][number];

export type SubscriptionEvent = PlayerEventMap['track_subscribed'] | PlayerEventMap['track_subscribe_failed'];

export type SessionEvent =
  | PlayerEventMap['session_connecting']
  | PlayerEventMap['session_established']
  | PlayerEventMap['session_closed'];

interface PlayaPlayerClass {
  new (...args: never[]): PlayaPlayer;
  readonly version: string;
  checkSupport(): SupportReport;
}

export interface PlayaInfo {
  version: string;
  support: SupportReport;
  state: PlayaPlayer['state'];
  activeMediaType: PlayaPlayer['activeMediaType'];
  readyState: number;
  readyStateLabel: string;
}

export interface PlayaCatalogTrack {
  name: string;
  packaging: CatalogTrack['packaging'];
  role?: NonNullable<CatalogTrack['role']>;
  renderGroup?: number;
  isLive: boolean;
}

export interface PlayaSubscription {
  trackName: string;
  mediaType: SubscriptionEvent['mediaType'];
  requestId: string;
  status: 'subscribed' | 'failed';
  errorCode?: string;
  reason?: string;
}

export interface PlayaSessionClose {
  code?: number;
  reason?: string;
}

export interface PlayaSession {
  url: string | null;
  draft: number | null;
  state: 'connecting' | 'established' | 'closed' | null;
  close: PlayaSessionClose | null;
}

export function toPlayaInfo(player: PlayaPlayer): PlayaInfo {
  // SAFETY: Playa keeps its version and support check as statics of the facade class.
  const Player = player.constructor as PlayaPlayerClass;
  const { readyState, readyStateLabel } = player.diagnosticSource;

  return {
    version: Player.version,
    support: Player.checkSupport(),
    state: player.state,
    activeMediaType: player.activeMediaType,
    readyState,
    readyStateLabel,
  };
}

export function toPlayaCatalogTracks(tracks: readonly CatalogTrack[]): PlayaCatalogTrack[] {
  return tracks.map(({ name, packaging, role, renderGroup, isLive }) => ({
    name,
    packaging,
    ...(!isUndefined(role) && { role }),
    ...(!isUndefined(renderGroup) && { renderGroup }),
    isLive,
  }));
}

export function toPlayaSubscription(event: SubscriptionEvent): PlayaSubscription {
  const { trackName, mediaType } = event;
  const requestId = String(event.requestId);

  if (event.type === 'track_subscribed') return { trackName, mediaType, requestId, status: 'subscribed' };

  return {
    trackName,
    mediaType,
    requestId,
    status: 'failed',
    errorCode: String(event.errorCode),
    reason: event.reason,
  };
}

export function toPlayaSession(session: PlayaSession, event: SessionEvent): PlayaSession {
  switch (event.type) {
    case 'session_connecting':
      return { url: event.url, draft: null, state: 'connecting', close: null };
    // Playa 0.7.0 announces `selectedVersion` as 0n, so the negotiated draft stays unknown.
    case 'session_established':
      return { ...session, state: 'established' };
    case 'session_closed':
      return {
        ...session,
        state: 'closed',
        close: {
          ...(!isUndefined(event.error) && { code: event.error }),
          ...(!isUndefined(event.reason) && { reason: event.reason }),
        },
      };
  }
}
