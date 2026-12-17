import type { PlayerDiagnosticSubscription, PlayerStats, SupportReport } from '@openmoq/player';
import { describe, expect, it } from 'vite-plus/test';

import {
  appendSample,
  PLAYA_STATS_HISTORY,
  type PlayaPlayer,
  type PlayaSession,
  type PlayaStatsSample,
  toPlayaCatalogTracks,
  toPlayaFailedSubscription,
  toPlayaInfo,
  toPlayaSession,
  toPlayaStatsSample,
  toPlayaSubscriptions,
} from '../shared/openmoq/playa-summary';

const SUPPORT: SupportReport = {
  supported: true,
  webTransport: true,
  webSocket: true,
  videoDecoder: true,
  audioDecoder: true,
  mediaSource: true,
  canvas: true,
  offscreenCanvas: true,
  audioContext: true,
  isSecureContext: true,
  transport: 'webtransport',
  decoder: 'webcodecs',
};

const STATS: PlayerStats = {
  timeToFirstFrameMs: 420,
  ttffBreakdown: null,
  currentLatencyMs: 900,
  captureTimestampAgeMs: 900,
  targetLatencyMs: 1_000,
  playbackDurationMs: 9_000,
  sessionAgeMs: 10_000,
  currentBitrate: 1_000_000,
  currentResolution: { width: 1280, height: 720 },
  currentVideoCodec: 'avc1.640028',
  currentAudioCodec: 'opus',
  qualitySwitchCount: 0,
  framesDecoded: 300,
  framesDropped: 0,
  framesRendered: 298,
  dropRatio: 0,
  videoPlaybackQuality: {
    totalVideoFrames: 290,
    droppedVideoFrames: 3,
    displayedVideoFrames: 287,
    creationTimeMs: 9_000,
  },
  videoBufferDepth: 1.5,
  audioBufferDepth: 1.2,
  videoDecoderQueueDepth: 2,
  objectsReceived: 600,
  bytesReceived: 1_250_000,
  gapsReceived: 1,
  gapCount: 2,
  stallCount: 1,
  gapJumpCount: 0,
  locmafObjectsRejected: 0,
  totalStallDurationMs: 350,
  decodeErrorCount: 0,
  recoveryActionCount: 1,
  reconnectCount: 0,
  avSkewMs: 12,
  avSkewEwmaMs: 10,
  loc: {
    gapDetectedCount: 0,
    skipForwardCount: 0,
    keyframeWaitingCount: 0,
    partialGroupAbandonedCount: 0,
    backlogShedCount: 0,
    recoveryActionCount: 0,
    syncResetCount: 0,
    videoEffectiveGapTimeoutMs: null,
    renderCushionMs: null,
  },
};

const SAMPLE: PlayaStatsSample = {
  sessionAgeMs: 10_000,
  stallCount: 1,
  totalStallDurationMs: 350,
  captureTimestampAgeMs: 900,
  avSkewMs: 12,
  avSkewEwmaMs: 10,
  gapCount: 2,
  gapsReceived: 1,
  gapJumpCount: 0,
  recoveryActionCount: 1,
  objectsReceived: 600,
  bytesReceived: 1_250_000,
};

const NO_SESSION: PlayaSession = { url: null, namespace: null, draft: null, transport: null, state: null, close: null };
const TRANSPORT = { kind: 'webtransport', protocol: 'moqt-16' } as const;

class TestPlaya {
  static version = '0.7.0';
  static checkSupport = () => SUPPORT;

  state = 'playing';
  activeMediaType = 'canvas';
  diagnosticSource = { readyState: 2, readyStateLabel: 'HAVE_MEDIA' };
}

describe('toPlayaInfo', () => {
  it('reads the facade, its class and its engine', () => {
    // SAFETY: `toPlayaInfo` reads only what `TestPlaya` defines.
    const player = new TestPlaya() as unknown as PlayaPlayer;

    expect(toPlayaInfo(player)).toEqual({
      version: '0.7.0',
      support: SUPPORT,
      state: 'playing',
      activeMediaType: 'canvas',
      readyState: 2,
      readyStateLabel: 'HAVE_MEDIA',
    });
  });
});

describe('toPlayaCatalogTracks', () => {
  it('keeps the summary fields and omits absent ones', () => {
    const tracks = toPlayaCatalogTracks([
      {
        name: 'video',
        packaging: 'loc',
        role: 'video',
        renderGroup: 1,
        altGroup: 0,
        isLive: true,
        codec: 'avc1.640028',
        bitrate: 4_500_000,
        width: 1920,
        height: 1080,
        framerate: 60,
        targetLatency: 1_000,
        mimeType: 'video/mp4',
        initData: 'AAAA',
      },
      { name: 'audio', packaging: 'cmaf', isLive: false, samplerate: 48_000, channelConfig: '2', lang: 'en' },
      { name: 'data', packaging: 'loc', isLive: false },
    ]);

    expect(tracks).toEqual([
      {
        name: 'video',
        packaging: 'loc',
        role: 'video',
        renderGroup: 1,
        altGroup: 0,
        isLive: true,
        codec: 'avc1.640028',
        bitrate: 4_500_000,
        width: 1920,
        height: 1080,
        framerate: 60,
        targetLatency: 1_000,
      },
      { name: 'audio', packaging: 'cmaf', isLive: false, samplerate: 48_000, channelConfig: '2', lang: 'en' },
      { name: 'data', packaging: 'loc', isLive: false },
    ]);
  });
});

describe('toPlayaSubscriptions', () => {
  it('copies the name, media type and request id of each active subscription', () => {
    // SAFETY: the summary never reads the connection, which the store must not hold.
    const connection = {} as PlayerDiagnosticSubscription['connection'];
    const subscriptions = toPlayaSubscriptions([
      { connection, requestId: 4n, trackAlias: 1n, namespace: ['live'], name: 'video', mediaType: 'video' },
    ]);

    expect(subscriptions).toStrictEqual([
      { trackName: 'video', mediaType: 'video', requestId: '4', status: 'subscribed' },
    ]);
  });
});

describe('toPlayaFailedSubscription', () => {
  it('keeps the error code and reason', () => {
    const subscription = toPlayaFailedSubscription({
      type: 'track_subscribe_failed',
      trackName: 'audio',
      mediaType: 'audio',
      requestId: 6n,
      errorCode: 18_446_744_073_709_551_615n,
      reason: 'track does not exist',
    });

    expect(subscription).toEqual({
      trackName: 'audio',
      mediaType: 'audio',
      requestId: '6',
      status: 'failed',
      errorCode: '18446744073709551615',
      reason: 'track does not exist',
    });
  });
});

describe('toPlayaSession', () => {
  it('follows a session from connecting to closed', () => {
    const connecting = toPlayaSession(NO_SESSION, { type: 'session_connecting', url: 'https://relay.example/moq' });
    const established = toPlayaSession(connecting, { type: 'session_established', selectedVersion: 0n });
    const closed = toPlayaSession(established, { type: 'session_closed', error: 0, reason: 'bye' });

    expect(connecting).toEqual({ ...NO_SESSION, url: 'https://relay.example/moq', state: 'connecting' });
    expect(established).toEqual({ ...connecting, state: 'established' });
    expect(closed).toEqual({ ...connecting, state: 'closed', close: { code: 0, reason: 'bye' } });
  });

  it('omits what a close does not report', () => {
    const closed = toPlayaSession(NO_SESSION, { type: 'session_closed' });

    expect(closed.close).toEqual({});
  });

  it('keeps the namespace and transport of a closed session', () => {
    const established: PlayaSession = { ...NO_SESSION, namespace: 'live', transport: TRANSPORT, state: 'established' };
    const closed = toPlayaSession(established, { type: 'session_closed', reason: 'bye' });

    expect(closed).toEqual({ ...established, state: 'closed', close: { reason: 'bye' } });
  });

  it('starts over on a new connection, in the same namespace', () => {
    const closed: PlayaSession = {
      url: 'https://relay.example/moq',
      namespace: 'live',
      draft: 16,
      transport: TRANSPORT,
      state: 'closed',
      close: { reason: 'bye' },
    };
    const connecting = toPlayaSession(closed, { type: 'session_connecting', url: 'https://relay.example/other' });

    expect(connecting).toEqual({
      url: 'https://relay.example/other',
      namespace: 'live',
      draft: null,
      transport: null,
      state: 'connecting',
      close: null,
    });
  });
});

describe('toPlayaStatsSample', () => {
  it('keeps the frame counts on the WebCodecs path', () => {
    const sample = toPlayaStatsSample({ ...STATS, videoPlaybackQuality: null }, 'canvas');

    expect(sample).toEqual({ ...SAMPLE, framesDecoded: 300, framesRendered: 298, videoBufferDepth: 1.5 });
  });

  it('takes the frame totals of the <video> on the MSE path, under their own names', () => {
    const sample = toPlayaStatsSample(STATS, 'video');

    expect(sample).toEqual({ ...SAMPLE, totalVideoFrames: 290, droppedVideoFrames: 3 });
    expect(sample).not.toHaveProperty('framesDecoded');
    expect(sample).not.toHaveProperty('dropRatio');
  });

  it('omits what Playa has not measured', () => {
    const sample = toPlayaStatsSample(
      {
        ...STATS,
        captureTimestampAgeMs: null,
        videoPresentationObservation: null,
        avSkewMs: null,
        avSkewEwmaMs: null,
        videoPlaybackQuality: null,
      },
      'video'
    );

    expect(sample).not.toHaveProperty('captureTimestampAgeMs');
    expect(sample).not.toHaveProperty('avSkewMs');
    expect(sample).not.toHaveProperty('avSkewEwmaMs');
    expect(sample).not.toHaveProperty('totalVideoFrames');
    expect(sample).not.toHaveProperty('encodeToPresentationMs');
  });

  it('keeps the encode-to-presentation figure of a frame with an explicit encode anchor', () => {
    const videoPresentationObservation = {
      source: { namespaceFields: ['live'], name: 'video' },
      timeline: { namespaceFields: ['live'], name: 'video' },
      location: { groupId: '1', objectId: '0' },
      mediaPtsMs: 1_000,
      encodedWallclockMs: 5_000,
      presentedMediaTime: 1,
      presentedWallclockMs: 6_200,
      encodeToPresentationMs: 1_200,
    } as const;

    expect(toPlayaStatsSample({ ...STATS, videoPresentationObservation }, 'video')).toMatchObject({
      encodeToPresentationMs: 1_200,
    });
  });
});

describe('appendSample', () => {
  it('appends without changing the history it was given', () => {
    const history = [SAMPLE];
    const next = { ...SAMPLE, sessionAgeMs: 11_000 };

    expect(appendSample(history, next)).toEqual([SAMPLE, next]);
    expect(history).toEqual([SAMPLE]);
  });

  it('keeps only the newest samples', () => {
    const history = Array.from({ length: PLAYA_STATS_HISTORY }, (_, index) => ({ ...SAMPLE, sessionAgeMs: index }));
    const next = appendSample(history, { ...SAMPLE, sessionAgeMs: PLAYA_STATS_HISTORY });

    expect(next).toHaveLength(PLAYA_STATS_HISTORY);
    expect(next[0]?.sessionAgeMs).toBe(1);
    expect(next.at(-1)?.sessionAgeMs).toBe(PLAYA_STATS_HISTORY);
  });
});
