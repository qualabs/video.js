import { Player } from '@openmoq/playa';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { PlayaDiagnostics } from '../diagnostics';

type Engine = Player['diagnosticSource'];

type EngineEvent = Parameters<Parameters<Engine['on']>[1]>[0];

type Snapshot = ReturnType<Engine['diagnosticSnapshot']>;

type Connection = Snapshot['connections'][number]['connection'];

const SOURCE = { url: 'https://relay.example.com/moq', namespace: 'live' };
const REFUSAL = {
  type: 'track_subscribe_failed',
  trackName: 'video-4k',
  mediaType: 'video',
  requestId: 6n,
  errorCode: 4n,
  reason: 'Track does not exist',
} as const;

/** The engine surface the diagnostics read, with the session events a test emits as Playa would. */
class FakeEngine {
  readyStateLabel = 'HAVE_MEDIA';
  snapshot: Snapshot = {
    destroyed: false,
    state: 'playing',
    connections: [{ connection: connection('moqt-16'), endpoint: null }],
    tracks: [track('video-1080', 'video'), track('video-360', 'video'), track('audio', 'audio')],
    subscriptions: [subscription('video-1080', 'video'), subscription('audio', 'audio')],
  };

  #listeners: { type: string; listener: (event: never) => void }[] = [];

  on: Engine['on'] = (type, listener) => {
    const entry = { type, listener };

    this.#listeners.push(entry);

    return () => {
      this.#listeners = this.#listeners.filter((other) => other !== entry);
    };
  };

  diagnosticSnapshot(): Snapshot {
    return this.snapshot;
  }

  emit(event: EngineEvent): void {
    for (const entry of this.#listeners) {
      if (entry.type !== event.type) continue;

      // SAFETY: The listener stored for `event.type` was registered by `on(event.type)`, so it takes this payload.
      entry.listener(event as never);
    }
  }
}

function connection(protocol: string | null): Connection {
  // SAFETY: the diagnostics read only the draft and transport of a connection.
  return { draftVersion: 16, transportInfo: { kind: 'webtransport', protocol } } as Connection;
}

function track(name: string, mediaType: string | null): Snapshot['tracks'][number] {
  return { namespace: ['live'], name, mediaType, codec: null, packaging: 'cmaf' };
}

function subscription(name: string, mediaType: string): Snapshot['subscriptions'][number] {
  return { connection: connection('moqt-16'), requestId: 2n, trackAlias: null, namespace: ['live'], name, mediaType };
}

function setup({
  source = SOURCE,
  activeMediaType = 'video',
}: { source?: typeof SOURCE; activeMediaType?: Player['activeMediaType'] } = {}) {
  const engine = new FakeEngine();
  const diagnostics = new PlayaDiagnostics({ state: 'playing', activeMediaType, diagnosticSource: engine }, source);
  const unsubscribes = diagnostics.subscribe();

  return { engine, diagnostics, unsubscribes };
}

/** Playa's session up to `session_established`. */
function establish(engine: FakeEngine): void {
  engine.emit({ type: 'session_connecting', url: SOURCE.url });
  engine.emit({ type: 'session_established', selectedVersion: 16n });
}

function rowValue(diagnostics: PlayaDiagnostics, id: string): string | undefined {
  return diagnostics.read().find((row) => row.id === id)?.value;
}

beforeEach(() => {
  vi.spyOn(Player, 'checkSupport').mockReturnValue({
    ...Player.checkSupport(),
    supported: true,
    transport: 'webtransport',
    decoder: 'webcodecs',
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PlayaDiagnostics', () => {
  it.each([
    ['video', `${Player.version} · MSE (<video>)`],
    ['canvas', `${Player.version} · WebCodecs (<canvas>)`],
  ] as const)(
    'lists an established session on %s, with only the relay and namespace to copy',
    (activeMediaType, playa) => {
      const { engine, diagnostics } = setup({ activeMediaType });

      establish(engine);

      expect(diagnostics.read()).toStrictEqual([
        { id: 'relay', label: 'Relay', value: 'https://relay.example.com/moq', copy: true },
        { id: 'namespace', label: 'Namespace', value: 'live', copy: true },
        { id: 'draft', label: 'Draft', value: 'draft-16' },
        { id: 'transport', label: 'Transport', value: 'webtransport · moqt-16' },
        { id: 'session', label: 'Session', value: 'established' },
        { id: 'playa', label: 'Playa', value: playa },
        { id: 'player', label: 'Player', value: 'playing · HAVE_MEDIA' },
        { id: 'support', label: 'Support', value: 'webtransport · webcodecs' },
        { id: 'catalog', label: 'Catalog', value: '3 tracks (2 video, 1 audio)' },
        { id: 'subscriptions', label: 'Subscriptions', value: '2 active' },
      ]);
    }
  );

  it('lists no draft or transport until the session is established', () => {
    const { engine, diagnostics } = setup({ activeMediaType: null });

    engine.emit({ type: 'session_connecting', url: SOURCE.url });

    expect(diagnostics.read().map(({ id }) => id)).toEqual([
      'relay',
      'namespace',
      'session',
      'playa',
      'player',
      'support',
      'catalog',
      'subscriptions',
    ]);
    expect(rowValue(diagnostics, 'session')).toBe('connecting');
    expect(rowValue(diagnostics, 'playa')).toBe(Player.version);
  });

  it('lists no session before Playa connects', () => {
    const { diagnostics } = setup();

    expect(rowValue(diagnostics, 'session')).toBeUndefined();
  });

  it.each([
    [{ error: 0, reason: 'bye' }, 'closed (0: bye)'],
    [{ reason: 'bye' }, 'closed (bye)'],
    [{ error: 3 }, 'closed (3)'],
    [{}, 'closed'],
  ])('shows the close code and reason of %o, keeping the draft', (close, value) => {
    const { engine, diagnostics } = setup();

    establish(engine);
    engine.emit({ type: 'session_closed', ...close });

    expect(rowValue(diagnostics, 'session')).toBe(value);
    expect(rowValue(diagnostics, 'draft')).toBe('draft-16');
  });

  it.each([
    [
      'keeps only the origin and path of the relay',
      'https://user:secret@relay.example.com:4433/moq?jwt=abc#x',
      'https://relay.example.com:4433/moq',
    ],
    [
      'keeps the origin and path of a moqt relay',
      'moqt://relay.example.com:4433/moq?x=1',
      'moqt://relay.example.com:4433/moq',
    ],
    ['keeps a relay it cannot parse as is', 'relay.example.com/moq', 'relay.example.com/moq'],
  ])('%s', (_name, url, value) => {
    const { diagnostics } = setup({ source: { ...SOURCE, url } });

    expect(rowValue(diagnostics, 'relay')).toBe(value);
  });

  it('shows the transport kind alone without a protocol', () => {
    const { engine, diagnostics } = setup();

    engine.snapshot = { ...engine.snapshot, connections: [{ connection: connection(null), endpoint: null }] };
    establish(engine);

    expect(rowValue(diagnostics, 'transport')).toBe('webtransport');
  });

  it('counts the catalog tracks without roles', () => {
    const { engine, diagnostics } = setup();

    engine.snapshot = { ...engine.snapshot, tracks: [track('video', null)] };

    expect(rowValue(diagnostics, 'catalog')).toBe('1 track');
  });

  it('lists each refused track once after the counts, with its latest refusal', () => {
    const { engine, diagnostics } = setup();

    engine.emit({ ...REFUSAL, errorCode: 3n, reason: 'Unauthorized' });
    engine.emit(REFUSAL);
    engine.emit({ ...REFUSAL, trackName: 'audio-es', mediaType: 'audio', requestId: 8n, reason: '' });

    expect(diagnostics.read().slice(-3)).toEqual([
      { id: 'subscriptions', label: 'Subscriptions', value: '2 active · 2 refused' },
      { id: 'refused:video-4k', label: 'Refused', value: 'video-4k (4: Track does not exist)' },
      { id: 'refused:audio-es', label: 'Refused', value: 'audio-es (4)' },
    ]);
  });

  it('does not list a refused track again once it was active', () => {
    const { engine, diagnostics } = setup();
    const { snapshot } = engine;

    engine.emit(REFUSAL);
    engine.snapshot = { ...snapshot, subscriptions: [subscription('video-4k', 'video')] };

    expect(diagnostics.read().slice(-1)).toEqual([{ id: 'subscriptions', label: 'Subscriptions', value: '1 active' }]);

    engine.snapshot = { ...snapshot, subscriptions: [] };

    expect(diagnostics.read().slice(-1)).toEqual([{ id: 'subscriptions', label: 'Subscriptions', value: '0 active' }]);
  });

  it('stops following the session once unsubscribed', () => {
    const { engine, diagnostics, unsubscribes } = setup();

    establish(engine);

    for (const unsubscribe of unsubscribes) unsubscribe();

    engine.emit({ type: 'session_closed', error: 3 });
    engine.emit(REFUSAL);

    expect(rowValue(diagnostics, 'session')).toBe('established');
    expect(rowValue(diagnostics, 'refused:video-4k')).toBeUndefined();
  });
});
