import type {
  PlayerDiagnosticConnection,
  PlayerDiagnosticSubscription,
  PlayerEventMap,
  PlayerStats,
  SupportReport,
} from '@openmoq/player';
import type { OpenMoqAdapter } from '@videojs/openmoq-video';
import { isNil, isUndefined } from '@videojs/utils/predicate';

export const PLAYA_STATS_HISTORY = 300;

export type PlayaPlayer = NonNullable<OpenMoqAdapter['engine']>;

export type CatalogEvent = PlayerEventMap['catalog_received'] | PlayerEventMap['catalog_updated'];

type CatalogTrack = CatalogEvent['catalog']['tracks'][number];

export type SubscribeFailedEvent = PlayerEventMap['track_subscribe_failed'];

export type EstablishedEvent = PlayerEventMap['session_established'];

export type SessionEvent = PlayerEventMap['session_connecting'] | EstablishedEvent | PlayerEventMap['session_closed'];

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
  altGroup?: number;
  isLive: boolean;
  codec?: string;
  bitrate?: number;
  width?: number;
  height?: number;
  framerate?: number;
  samplerate?: number;
  channelConfig?: string;
  lang?: string;
  targetLatency?: number;
}

export interface PlayaSubscription {
  trackName: string;
  mediaType: PlayerDiagnosticSubscription['mediaType'];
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
  namespace: string | null;
  draft: number | null;
  transport: PlayerDiagnosticConnection['connection']['transportInfo'];
  state: 'connecting' | 'established' | 'closed' | null;
  close: PlayaSessionClose | null;
}

export interface PlayaStatsSample {
  sessionAgeMs: number;
  stallCount: number;
  totalStallDurationMs: number;
  captureTimestampAgeMs?: number;
  encodeToPresentationMs?: number;
  avSkewMs?: number;
  avSkewEwmaMs?: number;
  gapCount: number;
  gapsReceived: number;
  gapJumpCount: number;
  recoveryActionCount: number;
  objectsReceived: number;
  bytesReceived: number;
  totalVideoFrames?: number;
  droppedVideoFrames?: number;
  framesDecoded?: number;
  framesRendered?: number;
  videoBufferDepth?: number;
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
  return tracks.map(
    ({
      name,
      packaging,
      role,
      renderGroup,
      altGroup,
      isLive,
      codec,
      bitrate,
      width,
      height,
      framerate,
      samplerate,
      channelConfig,
      lang,
      targetLatency,
    }) => ({
      name,
      packaging,
      ...(!isUndefined(role) && { role }),
      ...(!isUndefined(renderGroup) && { renderGroup }),
      ...(!isUndefined(altGroup) && { altGroup }),
      isLive,
      ...(!isUndefined(codec) && { codec }),
      ...(!isUndefined(bitrate) && { bitrate }),
      ...(!isUndefined(width) && { width }),
      ...(!isUndefined(height) && { height }),
      ...(!isUndefined(framerate) && { framerate }),
      ...(!isUndefined(samplerate) && { samplerate }),
      ...(!isUndefined(channelConfig) && { channelConfig }),
      ...(!isUndefined(lang) && { lang }),
      ...(!isUndefined(targetLatency) && { targetLatency }),
    })
  );
}

export function toPlayaSubscriptions(subscriptions: readonly PlayerDiagnosticSubscription[]): PlayaSubscription[] {
  return subscriptions.map(({ name, mediaType, requestId }) => ({
    trackName: name,
    mediaType,
    requestId: String(requestId),
    status: 'subscribed',
  }));
}

export function toPlayaFailedSubscription(event: SubscribeFailedEvent): PlayaSubscription {
  return {
    trackName: event.trackName,
    mediaType: event.mediaType,
    requestId: String(event.requestId),
    status: 'failed',
    errorCode: String(event.errorCode),
    reason: event.reason,
  };
}

export function toPlayaSession(session: PlayaSession, event: SessionEvent): PlayaSession {
  switch (event.type) {
    case 'session_connecting':
      return { ...session, url: event.url, draft: null, transport: null, state: 'connecting', close: null };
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

export function toPlayaStatsSample(
  stats: PlayerStats,
  activeMediaType: PlayaPlayer['activeMediaType']
): PlayaStatsSample {
  const { captureTimestampAgeMs, videoPresentationObservation, avSkewMs, avSkewEwmaMs, videoPlaybackQuality } = stats;

  return {
    sessionAgeMs: stats.sessionAgeMs,
    stallCount: stats.stallCount,
    totalStallDurationMs: stats.totalStallDurationMs,
    ...(!isNil(captureTimestampAgeMs) && { captureTimestampAgeMs }),
    ...(!isNil(videoPresentationObservation) && {
      encodeToPresentationMs: videoPresentationObservation.encodeToPresentationMs,
    }),
    ...(!isNil(avSkewMs) && { avSkewMs }),
    ...(!isNil(avSkewEwmaMs) && { avSkewEwmaMs }),
    gapCount: stats.gapCount,
    gapsReceived: stats.gapsReceived,
    gapJumpCount: stats.gapJumpCount,
    recoveryActionCount: stats.recoveryActionCount,
    objectsReceived: stats.objectsReceived,
    bytesReceived: stats.bytesReceived,
    ...(!isNil(videoPlaybackQuality) && {
      totalVideoFrames: videoPlaybackQuality.totalVideoFrames,
      droppedVideoFrames: videoPlaybackQuality.droppedVideoFrames,
    }),
    // On MSE the `<video>` decodes, so Playa's frame counts describe WebCodecs only; MSE has `videoPlaybackQuality`.
    // On WebCodecs, Playa's video buffer depth is its queued groups times the group duration, not time ahead of play.
    ...(activeMediaType === 'canvas' && {
      framesDecoded: stats.framesDecoded,
      framesRendered: stats.framesRendered,
      videoBufferDepth: stats.videoBufferDepth,
    }),
  };
}

export function appendSample(history: readonly PlayaStatsSample[], sample: PlayaStatsSample): PlayaStatsSample[] {
  return [...history.slice(1 - PLAYA_STATS_HISTORY), sample];
}
