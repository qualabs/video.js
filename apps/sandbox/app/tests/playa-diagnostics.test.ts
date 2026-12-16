import { describe, expect, it } from 'vite-plus/test';

import { toPlayaDiagnostics, toPlayaFigureDiagnostics, toPlayaMediaStats } from '../shared/openmoq/playa-diagnostics';
import type { PlayaCatalog, PlayaStatsState } from '../shared/openmoq/playa-stats';
import type { PlayaInfo, PlayaSession, PlayaStatsSample } from '../shared/openmoq/playa-summary';
import { SUPPORT, URL } from './playa-fakes';

const NO_SESSION: PlayaSession = { url: null, namespace: null, draft: null, transport: null, state: null, close: null };
const SESSION: PlayaSession = {
  url: URL,
  namespace: 'live',
  draft: 16,
  transport: { kind: 'webtransport', protocol: 'moqt-16' },
  state: 'established',
  close: null,
};
const INFO: PlayaInfo = {
  version: '0.7.0',
  support: SUPPORT,
  state: 'playing',
  activeMediaType: 'video',
  readyState: 2,
  readyStateLabel: 'HAVE_MEDIA',
};
const CATALOG: PlayaCatalog = {
  tracks: [
    { name: 'video-1080', packaging: 'cmaf', role: 'video', isLive: true },
    { name: 'video-360', packaging: 'cmaf', role: 'video', isLive: true },
    { name: 'audio', packaging: 'cmaf', role: 'audio', isLive: true },
  ],
  subscriptions: [
    { trackName: 'video-1080', mediaType: 'video', requestId: '2', status: 'subscribed' },
    { trackName: 'audio', mediaType: 'audio', requestId: '4', status: 'subscribed' },
  ],
  levels: [],
  currentLevel: -1,
  autoQuality: true,
  audioTracks: [],
  currentAudioTrack: -1,
};
const STATE: Pick<PlayaStatsState, 'playaInfo' | 'playaSession' | 'playaCatalog'> = {
  playaInfo: INFO,
  playaSession: SESSION,
  playaCatalog: CATALOG,
};

function valueOf(state: Partial<typeof STATE>, id: string): string | undefined {
  return toPlayaDiagnostics({ ...STATE, ...state }).find((row) => row.id === id)?.value;
}

describe('toPlayaDiagnostics', () => {
  it('lists nothing before the first engine', () => {
    expect(toPlayaDiagnostics({ playaInfo: null, playaSession: NO_SESSION, playaCatalog: null })).toEqual([]);
  });

  it('describes an established session on the MSE path, with only the relay and namespace to copy', () => {
    expect(toPlayaDiagnostics(STATE)).toStrictEqual([
      { id: 'relay', label: 'Relay', value: 'https://relay.example/moq', copy: true },
      { id: 'namespace', label: 'Namespace', value: 'live', copy: true },
      { id: 'draft', label: 'Draft', value: 'draft-16' },
      { id: 'transport', label: 'Transport', value: 'webtransport · moqt-16' },
      { id: 'session', label: 'Session', value: 'established' },
      { id: 'playa', label: 'Playa', value: '0.7.0 · MSE (<video>)' },
      { id: 'player', label: 'Player', value: 'playing · HAVE_MEDIA' },
      { id: 'support', label: 'Support', value: 'webtransport · webcodecs' },
      { id: 'catalog', label: 'Catalog', value: '3 tracks (2 video, 1 audio)' },
      { id: 'subscriptions', label: 'Subscriptions', value: '2 active' },
    ]);
  });

  it('leaves out the session rows Playa has not reported', () => {
    const ids = toPlayaDiagnostics({ ...STATE, playaSession: { ...NO_SESSION, url: URL, state: 'connecting' } }).map(
      ({ id }) => id
    );

    expect(ids).toEqual(['relay', 'session', 'playa', 'player', 'support', 'catalog', 'subscriptions']);
  });

  it('keeps only the origin and path of the relay', () => {
    const playaSession = { ...SESSION, url: 'https://user:secret@relay.example:4433/moq?jwt=abc#x' };

    expect(valueOf({ playaSession }, 'relay')).toBe('https://relay.example:4433/moq');
    expect(valueOf({ playaSession: { ...SESSION, url: 'moqt://relay.example:4433/moq?x=1' } }, 'relay')).toBe(
      'moqt://relay.example:4433/moq'
    );
    expect(valueOf({ playaSession: { ...SESSION, url: 'relay.example/moq' } }, 'relay')).toBe('relay.example/moq');
  });

  it('shows the transport kind alone without a protocol', () => {
    const playaSession: PlayaSession = { ...SESSION, transport: { kind: 'webtransport', protocol: null } };

    expect(valueOf({ playaSession }, 'transport')).toBe('webtransport');
  });

  it.each([
    [{ code: 0, reason: 'bye' }, 'closed (0: bye)'],
    [{ reason: 'bye' }, 'closed (bye)'],
    [{ code: 3 }, 'closed (3)'],
    [{}, 'closed'],
  ])('shows the close code and reason of %o', (close, value) => {
    expect(valueOf({ playaSession: { ...SESSION, state: 'closed', close } }, 'session')).toBe(value);
  });

  it.each([
    ['canvas', '0.7.0 · WebCodecs (<canvas>)'],
    [null, '0.7.0'],
  ] as const)('names the render path on %s', (activeMediaType, value) => {
    expect(valueOf({ playaInfo: { ...INFO, activeMediaType } }, 'playa')).toBe(value);
  });

  it('gives the reason a browser cannot play', () => {
    const support = { ...SUPPORT, supported: false, transport: 'none', reason: 'No WebTransport' } as const;

    expect(valueOf({ playaInfo: { ...INFO, support } }, 'support')).toBe('Not supported: No WebTransport');
  });

  it('counts the catalog tracks without roles', () => {
    const playaCatalog: PlayaCatalog = { ...CATALOG, tracks: [{ name: 'video', packaging: 'loc', isLive: true }] };

    expect(valueOf({ playaCatalog }, 'catalog')).toBe('1 track');
  });

  it('lists each refused track after the counts', () => {
    const playaCatalog: PlayaCatalog = {
      ...CATALOG,
      subscriptions: [
        ...CATALOG.subscriptions,
        {
          trackName: 'video-4k',
          mediaType: 'video',
          requestId: '6',
          status: 'failed',
          errorCode: '4',
          reason: 'Track does not exist',
        },
        { trackName: 'audio-es', mediaType: 'audio', requestId: '8', status: 'failed', errorCode: '4' },
      ],
    };

    expect(toPlayaDiagnostics({ ...STATE, playaCatalog }).slice(-3)).toEqual([
      { id: 'subscriptions', label: 'Subscriptions', value: '2 active · 2 refused' },
      { id: 'refused:video-4k', label: 'Refused', value: 'video-4k (4: Track does not exist)' },
      { id: 'refused:audio-es', label: 'Refused', value: 'audio-es (4)' },
    ]);
  });

  it('returns rows that structuredClone copies', () => {
    const rows = toPlayaDiagnostics(STATE);

    expect(structuredClone(rows)).toStrictEqual(rows);
  });
});

const SAMPLE: PlayaStatsSample = {
  sessionAgeMs: 10_000,
  stallCount: 0,
  totalStallDurationMs: 0,
  gapCount: 0,
  gapsReceived: 0,
  gapJumpCount: 0,
  recoveryActionCount: 0,
  objectsReceived: 300,
  bytesReceived: 1_000_000,
};

function withSamples(...history: PlayaStatsSample[]) {
  return { playaStats: { latest: history.at(-1) ?? null, history }, playaCatalog: CATALOG };
}

describe('toPlayaMediaStats', () => {
  it('knows nothing before the first sample', () => {
    expect(toPlayaMediaStats({ playaStats: { latest: null, history: [] }, playaCatalog: null })).toStrictEqual({
      bytesLoaded: undefined,
      bandwidthEstimate: undefined,
      liveLatency: undefined,
      targetLiveLatency: undefined,
    });
  });

  it('reads the bytes received as the bytes loaded, with no bandwidth estimate across samples', () => {
    const stats = toPlayaMediaStats(withSamples({ ...SAMPLE, sessionAgeMs: 9_000, bytesReceived: 500_000 }, SAMPLE));

    expect(stats).toMatchObject({ bytesLoaded: 1_000_000, bandwidthEstimate: undefined });
  });

  it('reads the capture age as the live latency, and the video track target latency, in seconds', () => {
    const playaCatalog: PlayaCatalog = {
      ...CATALOG,
      tracks: CATALOG.tracks.map((track) => ({ ...track, targetLatency: track.name === 'video-1080' ? 1_500 : 500 })),
    };
    const stats = toPlayaMediaStats({
      ...withSamples({ ...SAMPLE, captureTimestampAgeMs: 2_250 }),
      playaCatalog,
    });

    expect(stats).toMatchObject({ liveLatency: 2.25, targetLiveLatency: 1.5 });
  });

  it('has no target latency without an active video track', () => {
    const playaCatalog: PlayaCatalog = {
      ...CATALOG,
      tracks: CATALOG.tracks.map((track) => ({ ...track, targetLatency: 1_500 })),
      subscriptions: CATALOG.subscriptions.filter(({ mediaType }) => mediaType === 'audio'),
    };

    expect(toPlayaMediaStats({ ...withSamples(SAMPLE), playaCatalog }).targetLiveLatency).toBeUndefined();
  });
});

describe('toPlayaFigureDiagnostics', () => {
  const TARGETED: PlayaCatalog = {
    ...CATALOG,
    tracks: CATALOG.tracks.map((track) => ({ ...track, targetLatency: track.name === 'video-1080' ? 1_500 : 500 })),
  };

  it('lists nothing before the first sample', () => {
    expect(
      toPlayaFigureDiagnostics({ playaInfo: null, playaStats: { latest: null, history: [] }, playaCatalog: null })
    ).toEqual([]);
  });

  it('labels the CMAF encode-to-presentation figure as clock-dependent and shows the video track target', () => {
    const rows = toPlayaFigureDiagnostics({
      playaInfo: INFO,
      ...withSamples({ ...SAMPLE, encodeToPresentationMs: 1_234 }),
      playaCatalog: TARGETED,
    });

    expect(rows).toStrictEqual([
      { id: 'encode-to-presentation', label: 'Encode to presentation', value: '1.23 s (unsynced clocks)' },
      { id: 'target-latency', label: 'Target latency', value: '1.5 s' },
    ]);
  });

  it('labels the LOC capture age as clock-dependent and says what the canvas frame counts count', () => {
    const rows = toPlayaFigureDiagnostics({
      playaInfo: { ...INFO, activeMediaType: 'canvas' },
      ...withSamples({ ...SAMPLE, captureTimestampAgeMs: -40 }),
    });

    expect(rows.map(({ id, value }) => [id, value])).toEqual([
      ['capture-age', '-0.04 s (unsynced clocks)'],
      ['frame-counts', 'decode commands, not output'],
    ]);
  });
});
