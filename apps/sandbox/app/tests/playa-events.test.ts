import { qualityFeature } from '@videojs/core';
import type { PlayerTarget } from '@videojs/core/dom';
import { createStore } from '@videojs/store';
import { isBoolean, isNumber, isString } from '@videojs/utils/predicate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { playaEventsFeature, selectPlayaEvents } from '../shared/openmoq/playa-events';
import { HlsMedia, LEVEL, TestMedia, TestPlaya, TTFF_BREAKDOWN, URL } from './playa-fakes';

function setup(engine: TestPlaya | null = null, media = new TestMedia()) {
  const store = createStore<PlayerTarget>()(playaEventsFeature);

  media.engine = engine;

  // SAFETY: the feature reads only `engine` and media events, which `TestMedia` provides.
  const detach = store.attach({ media: media as unknown as PlayerTarget['media'], container: null });

  return { media, store, detach };
}

function connect(engine: TestPlaya): void {
  engine.diagnosticSource.emit('session_connecting', { type: 'session_connecting', url: URL });
}

function stall(engine: TestPlaya, durationMs = 250): void {
  engine.diagnosticSource.emit('stall', { type: 'stall', durationMs });
}

function catchUp(engine: TestPlaya, active: boolean, rate: number): void {
  engine.diagnosticSource.emit('catch_up_changed', {
    type: 'catch_up_changed',
    active,
    rate,
    latencyMs: 3_000,
    targetMs: 2_000,
  });
}

describe('playaEventsFeature', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // The sandbox tests run in Node, and `getMediaEngineName` first checks for a native media element.
    vi.stubGlobal('HTMLMediaElement', class {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('logs a row per facade and engine event, in order', () => {
    const engine = new TestPlaya();
    const { media, store } = setup();

    media.replace(engine);
    connect(engine);
    engine.diagnosticSource.emit('first_frame', { type: 'first_frame' });
    engine.emit('statechange', { state: 'playing' });
    engine.emit('qualitychange', { level: LEVEL, auto: true });

    expect(store.state.playaEvents).toEqual([
      { id: 1, time: 0, source: 'engine', type: 'session_connecting', details: { url: URL } },
      { id: 2, time: 0, source: 'engine', type: 'first_frame', details: {} },
      { id: 3, time: 0, source: 'facade', type: 'statechange', details: { state: 'playing' } },
      {
        id: 4,
        time: 0,
        source: 'facade',
        type: 'qualitychange',
        details: { trackName: 'video', label: '720p', bitrate: 1e6, auto: true },
      },
    ]);
  });

  it('ignores the events it does not log', () => {
    const engine = new TestPlaya();
    const { store } = setup(engine);

    engine.emit('timeupdate', { currentTime: 1 });
    engine.emit('stall', { durationMs: 250 });
    engine.diagnosticSource.emit('sync_skew', { type: 'sync_skew', skewMs: 3, ewmaMs: 2 });

    expect(store.state.playaEvents).toEqual([]);
  });

  it('is absent from a store without it', () => {
    const store = createStore<PlayerTarget>()(qualityFeature);

    expect(selectPlayaEvents(store.state)).toBeUndefined();
  });

  it('does nothing on a media of another engine', () => {
    const engine = new TestPlaya();
    const { media, store } = setup(engine, new HlsMedia());

    media.replace(new TestPlaya());

    expect(store.state.playaEvents).toEqual([]);
    expect(engine.listenerCount + engine.diagnosticSource.listenerCount).toBe(0);
  });

  it('logs a catch-up when it starts and ends, not on each rate step', () => {
    const engine = new TestPlaya();
    const { store } = setup(engine);

    catchUp(engine, true, 1.05);
    catchUp(engine, true, 1.1);
    catchUp(engine, false, 1);
    catchUp(engine, false, 1);

    expect(store.state.playaEvents.map(({ details }) => details)).toEqual([
      { active: true, rate: 1.05, latencyMs: 3_000, targetMs: 2_000 },
      { active: false, rate: 1, latencyMs: 3_000, targetMs: 2_000 },
    ]);
  });

  it('times rows from the engine load start', () => {
    const engine = new TestPlaya();
    const { store } = setup(engine);

    vi.setSystemTime(10_000);
    stall(engine);
    connect(engine);
    vi.setSystemTime(11_500);
    stall(engine);
    connect(engine);
    vi.setSystemTime(12_000);
    stall(engine);

    expect(store.state.playaEvents.map(({ time }) => time)).toEqual([0, 0, 1_500, 1_500, 2_000]);
  });

  it('times a late bind from the engine session age', () => {
    const engine = new TestPlaya();

    vi.setSystemTime(10_000);
    engine.diagnosticSource.stats = {
      ...engine.diagnosticSource.stats,
      sessionAgeMs: 4_000,
      ttffBreakdown: TTFF_BREAKDOWN,
    };

    const { store } = setup(engine);

    vi.setSystemTime(10_500);
    stall(engine);

    expect(store.state.playaEvents[0]?.time).toBe(4_500);
  });

  it('times a bind in the load start millisecond from the load start, through a reconnect', () => {
    const engine = new TestPlaya();

    vi.setSystemTime(10_000);
    engine.diagnosticSource.stats = { ...engine.diagnosticSource.stats, ttffBreakdown: TTFF_BREAKDOWN };

    const { store } = setup(engine);

    vi.setSystemTime(10_500);
    stall(engine);
    vi.setSystemTime(12_000);
    connect(engine);
    vi.setSystemTime(12_500);
    stall(engine);

    expect(store.state.playaEvents.map(({ time }) => time)).toEqual([500, 2_000, 2_500]);
  });

  it('empties on a source change and starts the next log over', () => {
    const previous = new TestPlaya();
    const next = new TestPlaya();
    const { media, store } = setup(previous);

    vi.setSystemTime(10_000);
    connect(previous);
    vi.setSystemTime(12_000);
    stall(previous);
    media.replace(null);

    expect(store.state.playaEvents).toEqual([]);
    expect(previous.listenerCount + previous.diagnosticSource.listenerCount).toBe(0);

    media.replace(next);
    stall(previous);
    connect(next);

    expect(store.state.playaEvents).toEqual([
      { id: 1, time: 0, source: 'engine', type: 'session_connecting', details: { url: URL } },
    ]);
  });

  it("keeps a failed load's rows through its player teardown", () => {
    const engine = new TestPlaya();
    const { media, store } = setup(engine);

    connect(engine);
    engine.diagnosticSource.emit('error', {
      type: 'error',
      error: { severity: 'fatal', source: 'connection', code: 4099, message: 'lost', timestampMs: 0 },
    });

    const rows = store.state.playaEvents;

    media.engine = null;
    engine.emit('statechange', { state: 'idle' });
    engine.diagnosticSource.emit('session_closed', { type: 'session_closed', reason: 'destroyed' });

    expect(rows.map(({ type }) => type)).toEqual(['session_connecting', 'error']);
    expect(store.state.playaEvents).toBe(rows);
  });

  it('leaves no listener after detach', () => {
    const engine = new TestPlaya();
    const { media, store, detach } = setup(engine);

    detach();
    media.replace(new TestPlaya());
    stall(engine);

    expect(engine.listenerCount + engine.diagnosticSource.listenerCount).toBe(0);
    expect(store.state.playaEvents).toEqual([]);
  });

  it('holds only primitives, which structuredClone copies', () => {
    const engine = new TestPlaya();
    const { store } = setup(engine);
    const source = engine.diagnosticSource;

    source.emit('track_subscribed', {
      type: 'track_subscribed',
      trackName: 'video',
      mediaType: 'video',
      requestId: 2n,
    });
    source.emit('quality_switch_failed', {
      type: 'quality_switch_failed',
      fromTrackName: 'video-720',
      toTrackName: 'video-360',
      reason: 'manual',
      error: new Error('boom'),
    });
    source.emit('error', {
      type: 'error',
      error: {
        severity: 'degraded',
        source: 'connection',
        code: 4100,
        message: 'update failed',
        cause: new Error('boom'),
        timestampMs: 0,
        context: { requestId: 4n, forward: 1, target: { groupId: 1n } },
      },
    });

    const rows = selectPlayaEvents(store.state)?.playaEvents;
    const values = rows?.flatMap(({ details, ...row }) => [...Object.values(row), ...Object.values(details)]);

    expect(rows).toHaveLength(3);
    expect(values?.filter((value) => !isString(value) && !isNumber(value) && !isBoolean(value))).toEqual([]);
    expect(structuredClone(rows)).toStrictEqual(rows);
  });
});
