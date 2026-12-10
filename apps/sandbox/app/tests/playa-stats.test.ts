import type { SupportReport } from '@openmoq/player';
import { qualityFeature } from '@videojs/core';
import type { PlayerTarget } from '@videojs/core/dom';
import { OpenMoqAdapter } from '@videojs/openmoq-video';
import { createStore } from '@videojs/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { toPlayaCatalogView } from '../shared/openmoq/playa-catalog-view';
import { playaStatsFeature, selectPlayaStats } from '../shared/openmoq/playa-stats';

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
const URL = 'https://relay.example/moq';
const LEVEL = {
  index: 0,
  trackName: 'video',
  label: '720p',
  codec: 'avc1.640028',
  width: 1280,
  height: 720,
  bitrate: 1e6,
};
const AUDIO_TRACK = { index: 0, trackName: 'audio', label: 'English', language: 'en', codec: 'opus' };
const VIDEO_TRACK = { name: 'video', packaging: 'loc', role: 'video', isLive: true, codec: 'avc1.640028' };
const CATALOG_TRACKS = [VIDEO_TRACK, { name: 'audio', packaging: 'loc', role: 'audio', isLive: true }];

type Handler = (data: never) => void;

/** Records each listener, so a test can emit Playa's events and count the ones still live. */
class TestEmitter {
  readonly handlers = new Map<string, Set<Handler>>();

  on(event: string, handler: Handler): () => void {
    const handlers = this.handlers.get(event) ?? new Set();

    handlers.add(handler);
    this.handlers.set(event, handlers);

    return () => handlers.delete(handler);
  }

  emit(event: string, data: unknown = {}): void {
    for (const handler of this.handlers.get(event) ?? []) {
      // SAFETY: tests emit each event with the payload Playa sends with it.
      handler(data as never);
    }
  }

  get listenerCount(): number {
    return [...this.handlers.values()].reduce((count, handlers) => count + handlers.size, 0);
  }
}

/** Stands for the engine's `MoqtConnection`, which a store must never hold. */
class TestConnection {
  draftVersion = 16;

  close(): void {
    this.draftVersion = 0;
  }
}

const CONNECTION = new TestConnection();

function activeSubscription(name: string, mediaType: 'video' | 'audio', requestId: bigint) {
  return { connection: CONNECTION, requestId, trackAlias: null, namespace: ['live'], name, mediaType };
}

class TestDiagnosticSource extends TestEmitter {
  readyState = 0;
  readyStateLabel = 'HAVE_NOTHING';
  stats = { sessionAgeMs: 0, framesDecoded: 30, videoPlaybackQuality: null };
  connections: { connection: TestConnection }[] = [];
  subscriptions: ReturnType<typeof activeSubscription>[] = [];

  diagnosticSnapshot() {
    return { connections: this.connections, subscriptions: this.subscriptions };
  }
}

class TestPlaya extends TestEmitter {
  static version = '0.7.0';
  static checkSupport = () => SUPPORT;

  state = 'loading';
  activeMediaType: 'video' | 'canvas' | null = null;
  levels = [LEVEL];
  currentLevel = -1;
  autoQuality = true;
  audioTracks = [AUDIO_TRACK];
  currentAudioTrack = -1;
  videoGroups = [{ altGroup: 1, tracks: [VIDEO_TRACK] }];
  diagnosticSource = new TestDiagnosticSource();
}

class TestMedia extends EventTarget {
  static readonly engineName = OpenMoqAdapter.engineName;

  engine: TestPlaya | null = null;

  /** Mirrors the adapter's source change: `emptied` with no engine, then `loadstart` with the new one. */
  replace(engine: TestPlaya | null): void {
    this.engine = null;
    this.dispatchEvent(new Event('emptied'));
    this.engine = engine;

    if (engine) this.dispatchEvent(new Event('loadstart'));
  }
}

class HlsMedia extends TestMedia {
  static override readonly engineName = 'hlsjs';
}

function setup(engine: TestPlaya | null = null, media = new TestMedia()) {
  const store = createStore<PlayerTarget>()(playaStatsFeature);

  media.engine = engine;

  // SAFETY: the feature reads only `engine` and media events, which `TestMedia` provides.
  const detach = store.attach({ media: media as unknown as PlayerTarget['media'], container: null });

  return { media, store, detach };
}

function play(engine: TestPlaya, activeMediaType: 'video' | 'canvas'): void {
  const source = engine.diagnosticSource;

  source.emit('session_connecting', { type: 'session_connecting', url: URL });
  source.connections = [{ connection: CONNECTION }];
  source.emit('session_established', { type: 'session_established', selectedVersion: 0n });
  source.emit('catalog_received', { type: 'catalog_received', catalog: { version: 1, tracks: CATALOG_TRACKS } });
  engine.currentLevel = 0;
  engine.currentAudioTrack = 0;
  source.emit('selection_changed', { type: 'selection_changed' });
  source.subscriptions = [activeSubscription('video', 'video', 2n)];
  source.emit('track_subscribed', { type: 'track_subscribed', trackName: 'video', mediaType: 'video', requestId: 2n });

  engine.activeMediaType = activeMediaType;
  engine.state = 'playing';
  source.readyState = 2;
  source.readyStateLabel = 'HAVE_MEDIA';
  engine.emit('ready');
  engine.emit('statechange', { state: 'playing' });
}

describe('playaStatsFeature', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // The sandbox tests run in Node, and `getMediaEngineName` first checks for a native media element.
    vi.stubGlobal('HTMLMediaElement', class {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(['video', 'canvas'] as const)('fills info, catalog and session when playing on %s', (activeMediaType) => {
    const engine = new TestPlaya();
    const { media, store } = setup();

    media.replace(engine);
    play(engine, activeMediaType);

    expect(selectPlayaStats(store.state)).toEqual({
      playaInfo: {
        version: '0.7.0',
        support: SUPPORT,
        state: 'playing',
        activeMediaType,
        readyState: 2,
        readyStateLabel: 'HAVE_MEDIA',
      },
      playaCatalog: {
        tracks: [
          { name: 'video', packaging: 'loc', role: 'video', isLive: true, codec: 'avc1.640028' },
          { name: 'audio', packaging: 'loc', role: 'audio', isLive: true },
        ],
        subscriptions: [{ trackName: 'video', mediaType: 'video', requestId: '2', status: 'subscribed' }],
        levels: [LEVEL],
        currentLevel: 0,
        autoQuality: true,
        audioTracks: [AUDIO_TRACK],
        currentAudioTrack: 0,
      },
      playaSession: { url: URL, draft: 16, state: 'established', close: null },
      playaStats: { latest: null, history: [] },
    });
  });

  it('is absent from a store without it', () => {
    const store = createStore<PlayerTarget>()(qualityFeature);

    expect(selectPlayaStats(store.state)).toBeUndefined();
  });

  it('does nothing on a media of another engine', () => {
    const engine = new TestPlaya();
    const { media, store } = setup(engine, new HlsMedia());

    media.replace(new TestPlaya());

    expect(store.state.playaInfo).toBeNull();
    expect(engine.listenerCount + engine.diagnosticSource.listenerCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stays empty until an engine exists', () => {
    const { store } = setup();

    expect(selectPlayaStats(store.state)).toEqual({
      playaInfo: null,
      playaCatalog: null,
      playaSession: { url: null, draft: null, state: null, close: null },
      playaStats: { latest: null, history: [] },
    });
  });

  it('seeds a late bind from the facade, with the video tracks only', () => {
    const engine = new TestPlaya();

    engine.activeMediaType = 'canvas';
    engine.diagnosticSource.subscriptions = [activeSubscription('video', 'video', 2n)];

    const { store } = setup(engine);

    expect(store.state.playaInfo?.activeMediaType).toBe('canvas');
    expect(store.state.playaCatalog?.tracks).toEqual([
      { name: 'video', packaging: 'loc', role: 'video', isLive: true, codec: 'avc1.640028' },
    ]);
    expect(store.state.playaCatalog?.levels).toEqual([LEVEL]);
    expect(store.state.playaCatalog?.subscriptions).toEqual([
      { trackName: 'video', mediaType: 'video', requestId: '2', status: 'subscribed' },
    ]);
  });

  it('follows quality and audio changes', () => {
    const engine = new TestPlaya();
    const { store } = setup(engine);

    engine.currentLevel = 1;
    engine.autoQuality = false;
    engine.emit('qualitychange', { level: LEVEL, auto: false });
    engine.currentAudioTrack = 1;
    engine.emit('audiochange', { track: AUDIO_TRACK });

    expect(store.state.playaCatalog).toMatchObject({ currentLevel: 1, autoQuality: false, currentAudioTrack: 1 });
  });

  it('follows a selection the facade adopts without an event', () => {
    const engine = new TestPlaya();
    const { store } = setup(engine);

    expect(store.state.playaCatalog).toMatchObject({ currentLevel: -1, currentAudioTrack: -1 });

    engine.currentLevel = 0;
    engine.diagnosticSource.emit('selection_changed', { type: 'selection_changed' });

    expect(store.state.playaCatalog).toMatchObject({ currentLevel: 0, currentAudioTrack: -1 });
  });

  it('rereads the selection on catalog_updated', () => {
    const engine = new TestPlaya();
    const { store } = setup(engine);
    const level = { ...LEVEL, trackName: 'video-1080', label: '1080p', width: 1920, height: 1080 };

    engine.levels = [level];
    engine.currentLevel = 0;
    engine.diagnosticSource.emit('catalog_updated', {
      type: 'catalog_updated',
      catalog: { version: 2, tracks: [{ ...VIDEO_TRACK, name: 'video-1080' }] },
    });

    expect(store.state.playaCatalog).toMatchObject({ levels: [level], currentLevel: 0 });
  });

  it('updates the panel rows on catalog_updated', () => {
    const engine = new TestPlaya();
    const { media, store } = setup();

    media.replace(engine);
    play(engine, 'video');
    engine.diagnosticSource.emit('catalog_updated', {
      type: 'catalog_updated',
      catalog: { version: 2, tracks: [{ ...VIDEO_TRACK, name: 'video-720', packaging: 'cmaf', altGroup: 1 }] },
    });

    expect(toPlayaCatalogView(store.state.playaCatalog).tracks.rows).toEqual([
      { id: 'video-720', cells: ['video-720', 'cmaf', 'video', '—', '1', 'avc1.640028', '—', '—', '—', '—', '—'] },
    ]);
  });

  it('lists a refused subscription until its track is active', () => {
    const engine = new TestPlaya();
    const { store } = setup(engine);
    const source = engine.diagnosticSource;

    source.subscriptions = [activeSubscription('audio', 'audio', 4n)];
    source.emit('track_subscribed', {
      type: 'track_subscribed',
      trackName: 'audio',
      mediaType: 'audio',
      requestId: 4n,
    });
    source.emit('track_subscribe_failed', {
      type: 'track_subscribe_failed',
      trackName: 'video',
      mediaType: 'video',
      requestId: 6n,
      errorCode: 4n,
      reason: 'not found',
    });

    expect(store.state.playaCatalog?.subscriptions).toEqual([
      { trackName: 'audio', mediaType: 'audio', requestId: '4', status: 'subscribed' },
      { trackName: 'video', mediaType: 'video', requestId: '6', status: 'failed', errorCode: '4', reason: 'not found' },
    ]);

    source.subscriptions = [...source.subscriptions, activeSubscription('video', 'video', 8n)];
    source.emit('track_subscribed', {
      type: 'track_subscribed',
      trackName: 'video',
      mediaType: 'video',
      requestId: 8n,
    });

    expect(store.state.playaCatalog?.subscriptions).toEqual([
      { trackName: 'audio', mediaType: 'audio', requestId: '4', status: 'subscribed' },
      { trackName: 'video', mediaType: 'video', requestId: '8', status: 'subscribed' },
    ]);
  });

  it('follows a rendition switch that sends no subscription event', () => {
    const engine = new TestPlaya();
    const source = engine.diagnosticSource;

    source.subscriptions = [activeSubscription('video-720', 'video', 2n)];

    const { store } = setup(engine);

    source.subscriptions = [activeSubscription('video-360', 'video', 8n)];
    vi.advanceTimersByTime(1_000);

    expect(store.state.playaCatalog?.subscriptions).toEqual([
      { trackName: 'video-360', mediaType: 'video', requestId: '8', status: 'subscribed' },
    ]);
  });

  it('drops a track the relay ended', () => {
    const engine = new TestPlaya();
    const source = engine.diagnosticSource;

    source.subscriptions = [activeSubscription('video', 'video', 2n), activeSubscription('audio', 'audio', 4n)];

    const { store } = setup(engine);

    source.subscriptions = [activeSubscription('audio', 'audio', 4n)];
    source.emit('track_unsubscribed', { type: 'track_unsubscribed', trackName: 'video', reason: 'track ended' });

    expect(store.state.playaCatalog?.subscriptions).toEqual([
      { trackName: 'audio', mediaType: 'audio', requestId: '4', status: 'subscribed' },
    ]);
  });

  it('resets every slice on a source change and ignores the old engine after it', () => {
    const previous = new TestPlaya();
    const next = new TestPlaya();
    const { media, store } = setup(previous);

    play(previous, 'video');
    media.replace(null);

    expect(store.state.playaInfo).toBeNull();
    expect(store.state.playaCatalog).toBeNull();
    expect(store.state.playaSession.state).toBeNull();
    expect(previous.listenerCount + previous.diagnosticSource.listenerCount).toBe(0);

    media.replace(next);
    previous.diagnosticSource.emit('session_closed', { type: 'session_closed', reason: 'bye' });
    next.diagnosticSource.emit('session_connecting', { type: 'session_connecting', url: URL });

    expect(store.state.playaSession).toEqual({ url: URL, draft: null, state: 'connecting', close: null });
    expect(store.state.playaInfo?.state).toBe('loading');
  });

  it('samples the engine stats every second', () => {
    const engine = new TestPlaya();
    const { store } = setup(engine);
    const source = engine.diagnosticSource;

    engine.activeMediaType = 'canvas';
    source.readyState = 2;
    vi.advanceTimersByTime(1_000);
    source.stats = { ...source.stats, sessionAgeMs: 2_000 };
    vi.advanceTimersByTime(1_000);

    const { latest, history } = store.state.playaStats;

    expect(latest).toMatchObject({ sessionAgeMs: 2_000, framesDecoded: 30 });
    expect(history.map(({ sessionAgeMs }) => sessionAgeMs)).toEqual([0, 2_000]);
    expect(store.state.playaInfo?.readyState).toBe(2);
  });

  it('keeps the last data and stops sampling after a failed load', () => {
    const engine = new TestPlaya();
    const { media, store } = setup(engine);

    vi.advanceTimersByTime(1_000);

    const slices = selectPlayaStats(store.state);

    media.engine = null;
    engine.state = 'idle';
    engine.emit('statechange', { state: 'idle' });
    engine.diagnosticSource.emit('session_closed', { type: 'session_closed', reason: 'destroyed' });
    vi.advanceTimersByTime(2_000);

    expect(selectPlayaStats(store.state)).toEqual(slices);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts a new history with the next source', () => {
    const { media, store } = setup(new TestPlaya());

    vi.advanceTimersByTime(2_000);
    media.replace(new TestPlaya());

    expect(store.state.playaStats).toEqual({ latest: null, history: [] });

    vi.advanceTimersByTime(1_000);

    expect(store.state.playaStats.history).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('leaves no timer or listener after detach', () => {
    const engine = new TestPlaya();
    const { media, store, detach } = setup(engine);

    detach();

    expect(vi.getTimerCount()).toBe(0);

    media.replace(new TestPlaya());
    engine.diagnosticSource.emit('session_connecting', { type: 'session_connecting', url: URL });

    expect(engine.listenerCount + engine.diagnosticSource.listenerCount).toBe(0);
    expect(store.state.playaInfo).toBeNull();
    expect(store.state.playaSession.state).toBeNull();
  });

  it('holds only data that structuredClone copies', () => {
    const engine = new TestPlaya();
    const { store } = setup(engine);

    play(engine, 'canvas');
    engine.diagnosticSource.emit('session_closed', { type: 'session_closed', error: 0, reason: 'bye' });
    vi.advanceTimersByTime(1_000);

    const slices = selectPlayaStats(store.state);

    expect(structuredClone(slices)).toStrictEqual(slices);
  });
});
