import {
  type Level,
  Player,
  PlayerErrorCode,
  type PlayerEventMap,
  type PlayerOptions,
  type VideoPresentation,
} from '@openmoq/playa';
import { isMediaVolumeCapable, MediaError, MediaReadyState } from '@videojs/media';
import { createTimeRange } from '@videojs/media/dom';
import { createPublicPromise, noop, type PublicPromise } from '@videojs/utils/function';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { OpenMoqAdapter, type OpenMoqSource } from '../index';

// The options each Player was built with, since Playa keeps them private.
const playerOptions = vi.hoisted((): PlayerOptions[] => []);

vi.mock('@openmoq/playa', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openmoq/playa')>();

  class Player extends actual.Player {
    constructor(...args: ConstructorParameters<typeof actual.Player>) {
      super(...args);
      playerOptions.push(args[1]);
    }
  }

  return { ...actual, Player };
});

const SOURCE: OpenMoqSource = { url: 'https://relay.example.com/moq', namespace: 'live' };
const OTHER_URL = 'https://relay.example.com/other';
const UNKNOWN_LIVE_VALUES = {
  streamType: 'unknown',
  duration: Number.NaN,
  targetLiveWindow: Number.NaN,
  liveEdgeStart: Number.NaN,
};
const LIVE_EVENTS = ['loadedmetadata', 'durationchange', 'streamtypechange', 'targetlivewindowchange', 'emptied'];
const RECOVERY_EVENTS = ['canplay', 'playing', 'canplaythrough'];
const STALL = { durationMs: 500 };
const ON_DEMAND_TRACK: CatalogVideoTrack = {
  name: 'video-720p',
  packaging: 'cmaf',
  isLive: false,
  trackDuration: 30_000,
};

type CatalogVideoTrack = Player['videoGroups'][number]['tracks'][number];

const adapters: OpenMoqAdapter[] = [];

// jsdom has no `WebTransport`, `VideoDecoder` or `MediaSource`, so Playa reports itself unsupported.
beforeEach(() => {
  vi.spyOn(Player, 'checkSupport').mockReturnValue({ ...Player.checkSupport(), supported: true });
});

afterEach(() => {
  for (const media of adapters.splice(0)) media.destroy();

  playerOptions.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Mirrors the host template: the canvas Playa may draw into sits beside the video. */
function setup({ canvas = true } = {}) {
  const container = document.createElement('div');
  const video = document.createElement('video');
  const media = new OpenMoqAdapter();

  adapters.push(media);
  container.append(video);

  if (canvas) container.append(document.createElement('canvas'));

  media.attach(video);

  return media;
}

function nextEvent(target: EventTarget, type: string): Promise<void> {
  return new Promise((resolve) => {
    target.addEventListener(type, () => resolve(), { once: true });
  });
}

function recordEvents(target: EventTarget, types: string[]): string[] {
  const events: string[] = [];

  for (const type of types) target.addEventListener(type, () => events.push(type));

  return events;
}

function liveValues(media: OpenMoqAdapter) {
  const { streamType, duration, targetLiveWindow, liveEdgeStart } = media;

  return { streamType, duration, targetLiveWindow, liveEdgeStart };
}

/** Stubs the relay session out of `load()` and lets a test emit the events Playa would. */
function stubPlaya() {
  const handlers: { player: Player; event: string; handler: (data: never) => void; off: boolean }[] = [];
  const on = Player.prototype.on;

  vi.spyOn(Player.prototype, 'load').mockResolvedValue();
  vi.spyOn(Player.prototype, 'on').mockImplementation(function (this: Player, event, handler) {
    const entry = { player: this, event, handler, off: false };
    const unsubscribe = on.call(this, event, handler);

    handlers.push(entry);

    return () => {
      entry.off = true;
      unsubscribe();
    };
  });

  // Reaches every current listener of the newest Player, as the adapter and its track mixin both listen to some events.
  return <K extends keyof PlayerEventMap>(event: K, data: PlayerEventMap[K]): void => {
    const player = handlers.at(-1)?.player;

    for (const entry of handlers) {
      if (entry.player !== player || entry.event !== event || entry.off) continue;

      // SAFETY: The handler stored for `event` was registered by `on(event)`, so it takes this event's payload.
      entry.handler(data as never);
    }
  };
}

/** Holds each `load()` until the test settles it, in call order. */
function deferLoads(): PublicPromise<void>[] {
  const loads: PublicPromise<void>[] = [];

  vi.spyOn(Player.prototype, 'load').mockImplementation(() => {
    const load = createPublicPromise<void>();

    loads.push(load);
    return load;
  });

  return loads;
}

function stubCatalog(tracks: CatalogVideoTrack[]): void {
  vi.spyOn(Player.prototype, 'videoGroups', 'get').mockReturnValue([{ altGroup: 1, tracks }]);
}

function level(index: number, trackName: string): Level {
  return { index, trackName, label: trackName, codec: 'avc1.640028', width: 1280, height: 720, bitrate: 1_000_000 };
}

/** Playa's order up to the catalog: `statechange` to `loading`, then `ready`. */
async function loadMetadata(media: OpenMoqAdapter, emit: ReturnType<typeof stubPlaya>): Promise<void> {
  media.source = SOURCE;
  await nextEvent(media, 'loadstart');

  const isLive = media.engine?.videoGroups[0]?.tracks[0]?.isLive !== false;

  emit('statechange', { state: 'loading' });
  emit('ready', { isLive, levels: [], audioTracks: [] });
}

/** Plays a loaded live stream from 12.5 s and pauses it, with Playa's state order. */
async function playThenPause(media: OpenMoqAdapter, emit: ReturnType<typeof stubPlaya>): Promise<void> {
  const state = vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('playing');

  vi.spyOn(Player.prototype, 'currentTime', 'get').mockReturnValue(12_500);
  await loadMetadata(media, emit);
  emit('statechange', { state: 'playing' });
  emit('play', {});
  emit('playing', {});
  state.mockReturnValue('paused');
  emit('statechange', { state: 'paused' });
  emit('pause', {});
}

/** Plays a loaded stream from 12.5 s up to Playa's first frame on the given surface. */
async function startPlaying(
  media: OpenMoqAdapter,
  emit: ReturnType<typeof stubPlaya>,
  mediaType: 'video' | 'canvas' = 'video'
) {
  const state = vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('playing');
  const currentTime = vi.spyOn(Player.prototype, 'currentTime', 'get').mockReturnValue(12_500);

  vi.spyOn(Player.prototype, 'activeMediaType', 'get').mockReturnValue(mediaType);
  await loadMetadata(media, emit);
  emit('statechange', { state: 'playing' });
  emit('play', {});
  emit('playing', {});

  return { state, currentTime };
}

/** Playa's media timeline from its oldest entry to its newest, in ms; the newest is where `startPlaying` plays from. */
function stubTimeline({ startMs = 2_500, endMs = 12_500 } = {}) {
  const seekable = vi.spyOn(Player.prototype, 'seekable', 'get').mockReturnValue(true);
  const seekableStart = vi.spyOn(Player.prototype, 'seekableStart', 'get').mockReturnValue(startMs);
  const duration = vi.spyOn(Player.prototype, 'duration', 'get').mockReturnValue(endMs);

  return { seekable, seekableStart, duration };
}

/** Playa's seek: admitted, then announced; `seeked` follows once the output lands. */
function stubSeek(emit: ReturnType<typeof stubPlaya>) {
  return vi.spyOn(Player.prototype, 'seek').mockImplementation(async (timeMs) => {
    emit('seeking', { targetTime: timeMs });
  });
}

/** Playa's jump, only while playing: `seeking` at once, then `seeked` at once on LOC or once the video lands on CMAF. */
function stubJump(emit: ReturnType<typeof stubPlaya>, { lands = true, jumps = true } = {}) {
  return vi.spyOn(Player.prototype, 'jumpToLive').mockImplementation(function (this: Player) {
    if (!jumps || this.state !== 'playing') return false;

    emit('seeking', { targetTime: 12_500 });

    if (lands) emit('seeked', { currentTime: 12_500 });

    return true;
  });
}

function timeRanges(ranges: { length: number; start(index: number): number; end(index: number): number }) {
  return Array.from({ length: ranges.length }, (_, index) => [ranges.start(index), ranges.end(index)]);
}

function failPlaya(emit: ReturnType<typeof stubPlaya>, code: number = PlayerErrorCode.CONNECTION_LOST): void {
  vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('error');
  emit('error', { severity: 'fatal', code, message: 'playa failure' });
  emit('statechange', { state: 'error' });
}

function presentation(renderedAtUs: number): VideoPresentation {
  return { frameTimestampUs: null, timestampDomain: 'unknown', renderedAtUs };
}

/** Without WebTransport in jsdom, a load fails, or is cut short by destroy, within a task. */
function flush(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * The Web Audio surface Playa touches, which jsdom lacks. jsdom also lacks WebCodecs and MSE, so Playa takes the LOC
 * path.
 */
class FakeAudioContext {
  static instances: FakeAudioContext[] = [];

  state: AudioContextState = 'suspended';
  destination = {};
  resume = vi.fn(async () => {
    this.state = 'running';
  });

  constructor() {
    FakeAudioContext.instances.push(this);
  }

  createGain() {
    return { gain: { value: 1 }, connect: vi.fn() };
  }

  async close() {
    this.state = 'closed';
  }
}

/** An `AudioContext` whose `resume()` settles only when the test calls `start()`. */
class DeferredAudioContext extends FakeAudioContext {
  start = () => {};

  override resume = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        this.start = () => {
          this.state = 'running';
          resolve();
        };
      })
  );
}

/** An `AudioContext` the browser refuses to start, as without a user gesture. */
class RejectingAudioContext extends FakeAudioContext {
  override resume = vi.fn(async () => {
    throw new DOMException('Not allowed', 'NotAllowedError');
  });
}

describe('OpenMoqAdapter', () => {
  describe('attach', () => {
    it('plays CMAF on a video without a sibling canvas', async () => {
      const emit = stubPlaya();
      const media = setup({ canvas: false });
      const events = recordEvents(media, ['loadstart', 'loadedmetadata', 'playing', 'error']);

      await startPlaying(media, emit, 'video');

      expect(media.engine).toBeInstanceOf(Player);
      // Playa takes a canvas it can never draw a visible frame on, instead of crashing on null in a teardown race.
      expect(playerOptions.at(-1)?.canvas).toMatchObject({ isConnected: false });
      expect(events).toEqual(['loadstart', 'loadedmetadata', 'playing']);
      expect(media.paused).toBe(false);
      expect(media.target!.hidden).toBe(false);
    });

    it('plays audio-only LOC on a video without a sibling canvas', async () => {
      const emit = stubPlaya();
      const media = setup({ canvas: false });

      vi.spyOn(Player.prototype, 'activeMediaType', 'get').mockReturnValue('canvas');
      vi.spyOn(Player.prototype, 'levels', 'get').mockReturnValue([]);
      await loadMetadata(media, emit);

      expect(media.error).toBeNull();
      expect(media.engine).toBeInstanceOf(Player);
      expect(media.readyState).toBe(MediaReadyState.HAVE_METADATA);
      expect(media.target!.hidden).toBe(false);
    });

    it('takes a canvas added after attach on the next load', async () => {
      const emit = stubPlaya();
      const media = setup({ canvas: false });
      const video = media.target!;
      const canvas = document.createElement('canvas');

      vi.spyOn(Player.prototype, 'activeMediaType', 'get').mockReturnValue('canvas');
      vi.spyOn(Player.prototype, 'levels', 'get').mockReturnValue([level(0, 'video-720p')]);
      vi.spyOn(Player.prototype, 'currentLevel', 'get').mockReturnValue(0);
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');
      video.parentNode!.append(canvas);
      media.load();
      await nextEvent(media, 'loadstart');
      emit('statechange', { state: 'loading' });
      emit('ready', { isLive: true, levels: [], audioTracks: [] });

      expect(media.error).toBeNull();
      expect(video.hidden).toBe(true);
      expect(canvas).toMatchObject({ hidden: false, width: 1280, height: 720 });
    });
  });

  describe('detach', () => {
    it('destroys the Player and ignores its load failing afterwards', async () => {
      const media = setup();
      const onError = vi.fn();

      media.addEventListener('error', onError);
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      const player = media.engine;

      media.detach();
      await flush();

      expect(media.engine).toBeNull();
      expect(player?.state).toBe('idle');
      expect(onError).not.toHaveBeenCalled();
    });
  });

  describe('src', () => {
    it('keeps the rest of the source', () => {
      const media = new OpenMoqAdapter();

      media.source = { ...SOURCE, catalogTrackName: 'catalog' };
      media.src = OTHER_URL;

      expect(media.source).toEqual({ ...SOURCE, catalogTrackName: 'catalog', url: OTHER_URL });
    });

    it('warns that src alone loads nothing without a source namespace', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const media = new OpenMoqAdapter();

      media.src = OTHER_URL;

      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]![0]).toContain('namespace');

      warn.mockClear();
      media.source = SOURCE;
      media.src = OTHER_URL;

      expect(warn).not.toHaveBeenCalled();
    });

    it('clears the source and drops the load in flight when emptied', async () => {
      const media = setup();
      const onError = vi.fn();

      media.addEventListener('error', onError);
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      const player = media.engine;

      media.src = '';
      await flush();

      expect(media.source).toBeNull();
      expect(media.engine).toBeNull();
      expect(player?.state).toBe('idle');
      expect(onError).not.toHaveBeenCalled();
    });
  });

  describe('source', () => {
    it('builds a Playa Player and fires loadstart', async () => {
      const media = setup();
      const loadstart = nextEvent(media, 'loadstart');

      media.source = SOURCE;
      await loadstart;

      expect(media.engine).toBeInstanceOf(Player);
    });

    it('destroys the previous Player before building one for a new source', async () => {
      const media = setup();
      const emptied = vi.fn();

      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      const previous = media.engine;

      media.addEventListener('emptied', emptied);
      media.source = { ...SOURCE, url: OTHER_URL };
      await nextEvent(media, 'loadstart');

      expect(emptied).toHaveBeenCalledOnce();
      expect(previous?.state).toBe('idle');
      expect(media.engine).toBeInstanceOf(Player);
      expect(media.engine).not.toBe(previous);
    });

    it('keeps the Player for a source equal field by field, a certHash by its bytes', async () => {
      stubPlaya();
      const media = setup();
      const certHash = () => new Uint8Array([0x3b, 0x59, 0x05, 0x2b]).buffer;
      const events = recordEvents(media, ['loadstart', 'emptied', 'sourcechange']);

      media.source = { ...SOURCE, catalogTrackName: 'catalog', certHash: certHash(), draftVersion: 18 };
      await nextEvent(media, 'loadstart');

      const engine = media.engine;

      media.source = { ...SOURCE, catalogTrackName: 'catalog', certHash: certHash(), draftVersion: 18 };
      media.src = SOURCE.url;
      await flush();

      expect(media.engine).toBe(engine);
      expect(events).toEqual(['sourcechange', 'loadstart']);
    });

    it.each<[string, Partial<OpenMoqSource>]>([
      ['url', { url: OTHER_URL }],
      ['namespace', { namespace: 'other' }],
      ['catalogTrackName', { catalogTrackName: 'other' }],
      ['certHash', { certHash: new Uint8Array([0x3b, 0x59, 0x05, 0x2c]).buffer }],
      ['certHash length', { certHash: new Uint8Array([0x3b, 0x59, 0x05, 0x2b, 0x00]).buffer }],
      ['draftVersion', { draftVersion: 14 }],
      // SAFETY: a PlayerOptions field beside the typed ones, which the Player also receives.
      ['field beside the typed ones', { autoplay: true } as Partial<OpenMoqSource>],
    ])('builds a new Player when the %s differs', async (_field, change) => {
      stubPlaya();
      const media = setup();
      const initial: OpenMoqSource = {
        ...SOURCE,
        catalogTrackName: 'catalog',
        certHash: new Uint8Array([0x3b, 0x59, 0x05, 0x2b]).buffer,
        draftVersion: 18,
      };

      media.source = initial;
      await nextEvent(media, 'loadstart');

      const previous = media.engine;
      const emptied = vi.fn();

      media.addEventListener('emptied', emptied);
      media.source = { ...initial, ...change };
      await nextEvent(media, 'loadstart');

      expect(emptied).toHaveBeenCalledOnce();
      expect(media.engine).not.toBe(previous);
    });

    it('reconnects an equal source on load()', async () => {
      stubPlaya();
      const media = setup();

      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      const previous = media.engine;

      media.source = { ...SOURCE };
      media.load();
      await nextEvent(media, 'loadstart');

      expect(media.engine).not.toBe(previous);
    });

    it.each([
      { name: 'the source is cleared', end: (media: OpenMoqAdapter) => (media.source = null) },
      { name: 'it detaches', end: (media: OpenMoqAdapter) => media.detach() },
    ])('shows the video and hides a blank canvas when $name after LOC', async ({ end }) => {
      const emit = stubPlaya();
      const media = setup();
      const video = media.target!;
      const canvas = video.parentNode!.querySelector('canvas')!;

      vi.spyOn(Player.prototype, 'activeMediaType', 'get').mockReturnValue('canvas');
      vi.spyOn(Player.prototype, 'levels', 'get').mockReturnValue([level(0, 'video-720p')]);
      vi.spyOn(Player.prototype, 'currentLevel', 'get').mockReturnValue(0);
      await loadMetadata(media, emit);

      expect(video.hidden).toBe(true);
      expect(canvas).toMatchObject({ hidden: false, width: 1280, height: 720 });

      end(media);

      expect(video.hidden).toBe(false);
      expect(canvas).toMatchObject({ hidden: true, width: 0, height: 0 });
      // The host's stylesheet enforces `hidden`; the adapter writes no inline `display`.
      expect([video.style.display, canvas.style.display]).toEqual(['', '']);
    });
  });

  describe('error', () => {
    it('reports a failed load as a fatal network error with its default message', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const media = setup();
      const onError = vi.fn();

      media.addEventListener('error', onError);
      media.source = SOURCE;
      await flush();

      expect(onError).toHaveBeenCalledOnce();
      expect(media.error).toMatchObject({
        code: MediaError.MEDIA_ERR_NETWORK,
        fatal: true,
        message: MediaError.defaultMessages[MediaError.MEDIA_ERR_NETWORK],
      });
      expect(media.error?.data).toEqual({ cause: expect.any(Error) });
      expect(warn).toHaveBeenCalledWith('[openmoq-video] Failed to load the source.', expect.any(Error));
    });

    it('clears for a new source and reports its failure again', async () => {
      const media = setup();
      const onError = vi.fn();

      media.addEventListener('error', onError);
      media.source = SOURCE;
      await flush();

      media.src = OTHER_URL;

      expect(media.error).toBeNull();

      await flush();

      expect(onError).toHaveBeenCalledTimes(2);
    });

    it('destroys the Player of a failed load and keeps currentSrc and the error', async () => {
      const media = setup();

      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      const player = media.engine;

      await flush();

      expect(media.engine).toBeNull();
      expect(player?.state).toBe('idle');
      expect(media.currentSrc).toBe(SOURCE.url);
      expect(media.error).toMatchObject({ code: MediaError.MEDIA_ERR_NETWORK, fatal: true });
    });

    it('fires emptied and clears currentSrc when the source is cleared after a failed load', async () => {
      const media = setup();
      const emptied = vi.fn();

      media.source = SOURCE;
      await flush();
      media.addEventListener('emptied', emptied);
      media.source = null;

      expect(emptied).toHaveBeenCalledOnce();
      expect(media.currentSrc).toBe('');
      expect(media.error).toBeNull();
    });

    it('fails LOC video without a canvas once, as an unsupported source, and releases the Player', async () => {
      const emit = stubPlaya();
      const loads = deferLoads();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const media = setup({ canvas: false });
      const events = recordEvents(media, ['error', 'loadedmetadata']);

      vi.spyOn(Player.prototype, 'activeMediaType', 'get').mockReturnValue('canvas');
      vi.spyOn(Player.prototype, 'levels', 'get').mockReturnValue([level(0, 'video-720p')]);
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      const player = media.engine;

      emit('statechange', { state: 'loading' });
      // Playa announces the levels right after `ready`, in the same call.
      emit('ready', { isLive: true, levels: [], audioTracks: [] });
      emit('levelsloaded', { levels: [level(0, 'video-720p')] });
      loads[0]!.reject(new Error('Player destroyed'));
      await flush();

      expect(events).toEqual(['error']);
      expect([media.videoRenditions.length, media.audioTracks.length]).toEqual([0, 0]);
      expect(media.error).toMatchObject({
        code: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED,
        fatal: true,
        message: MediaError.defaultMessages[MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED],
        data: { reason: 'canvas-required' },
      });
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('<canvas>'));
      expect(media.engine).toBeNull();
      expect(player?.state).toBe('idle');
      expect(media.currentSrc).toBe(SOURCE.url);
      expect(media.target!.hidden).toBe(false);
      await expect(media.play()).rejects.toThrow(expect.objectContaining({ name: 'NotSupportedError' }));
    });

    it('fails a switch to LOC video without a canvas the same way, and leaves paused false', async () => {
      const emit = stubPlaya();
      const media = setup({ canvas: false });
      const onError = vi.fn();
      const activeMediaType = vi.spyOn(Player.prototype, 'activeMediaType', 'get').mockReturnValue('video');

      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(Player.prototype, 'levels', 'get').mockReturnValue([level(0, 'video-720p')]);
      media.addEventListener('error', onError);
      await startPlaying(media, emit);

      expect(media.error).toBeNull();

      activeMediaType.mockReturnValue('canvas');
      emit('qualitychange', { level: level(0, 'video-720p'), auto: false });

      expect(onError).toHaveBeenCalledOnce();
      expect(media.error).toMatchObject({ code: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED, fatal: true });
      expect(media.engine).toBeNull();
      expect(media.paused).toBe(false);
    });

    it('keeps the fatal error Playa reported for the failed load', async () => {
      const emit = stubPlaya();
      const loads = deferLoads();
      const media = setup();
      const onError = vi.fn();

      media.addEventListener('error', onError);
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      const playing = media.play();

      emit('error', { severity: 'fatal', code: 1, message: 'Catalog subscription refused' });
      loads[0]!.reject(new Error('Catalog subscription refused'));

      await expect(playing).rejects.toThrow(expect.objectContaining({ name: 'NotSupportedError' }));
      await flush();

      expect(onError).toHaveBeenCalledOnce();
      expect(media.engine).toBeNull();
      expect(media.error).toMatchObject({ code: MediaError.MEDIA_ERR_CUSTOM, data: { playaErrorCode: 1 } });
    });

    it.each([
      ['CONNECTION_LOST', PlayerErrorCode.CONNECTION_LOST, MediaError.MEDIA_ERR_NETWORK],
      ['LOAD_FAILED', PlayerErrorCode.LOAD_FAILED, MediaError.MEDIA_ERR_NETWORK],
      ['VIDEO_DECODE_ERROR', PlayerErrorCode.VIDEO_DECODE_ERROR, MediaError.MEDIA_ERR_DECODE],
      ['MEDIA_GAP_UNRECOVERABLE', PlayerErrorCode.MEDIA_GAP_UNRECOVERABLE, MediaError.MEDIA_ERR_DECODE],
      ['CATALOG_LOAD_FAILED', PlayerErrorCode.CATALOG_LOAD_FAILED, MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED],
      ['ALL_TRACKS_REFUSED', PlayerErrorCode.ALL_TRACKS_REFUSED, MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED],
      ['SEEK_FAILED', PlayerErrorCode.SEEK_FAILED, MediaError.MEDIA_ERR_NETWORK],
      ['SELECTION_FAILED', PlayerErrorCode.SELECTION_FAILED, MediaError.MEDIA_ERR_CUSTOM],
    ])('reports a fatal %s as MediaError code %i', async (_name, playaErrorCode, code) => {
      const emit = stubPlaya();
      const media = setup();
      const onError = vi.fn();

      media.addEventListener('error', onError);
      await loadMetadata(media, emit);
      emit('error', { severity: 'fatal', code: playaErrorCode, message: 'playa failure' });

      expect(onError).toHaveBeenCalledOnce();
      expect(onError.mock.calls[0]?.[0]).toMatchObject({ error: media.error, message: media.error?.message });
      expect(media.error).toMatchObject({ code, fatal: true, data: { playaErrorCode, message: 'playa failure' } });
    });

    it("shows the default message of the mapped code instead of playa's", async () => {
      const emit = stubPlaya();
      const media = setup();

      await loadMetadata(media, emit);
      emit('error', { severity: 'fatal', code: PlayerErrorCode.CONNECTION_LOST, message: 'playa failure' });

      expect(media.error?.message).toBe(MediaError.defaultMessages[MediaError.MEDIA_ERR_NETWORK]);
    });

    it("warns with playa's code and message", async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const emit = stubPlaya();
      const media = setup();

      await loadMetadata(media, emit);
      emit('error', { severity: 'fatal', code: PlayerErrorCode.SUBSCRIPTION_REFUSED, message: 'catalog refused' });

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('0x1302: catalog refused'));
    });

    it("reports an unknown fatal code as a custom error with playa's message", async () => {
      const emit = stubPlaya();
      const media = setup();

      await loadMetadata(media, emit);
      emit('error', { severity: 'fatal', code: 0x1fff, message: 'playa failure' });

      expect(media.error).toMatchObject({
        code: MediaError.MEDIA_ERR_CUSTOM,
        fatal: true,
        message: 'playa failure',
        data: { playaErrorCode: 0x1fff, message: 'playa failure' },
      });
    });

    it('ignores a recoverable error', async () => {
      const emit = stubPlaya();
      const media = setup();
      const onError = vi.fn();

      media.addEventListener('error', onError);
      await loadMetadata(media, emit);
      emit('error', { severity: 'recoverable', code: PlayerErrorCode.SUBSCRIPTION_REFUSED, message: 'track refused' });

      expect(media.error).toBeNull();
      expect(onError).not.toHaveBeenCalled();
    });

    it('keeps the first fatal error', async () => {
      const emit = stubPlaya();
      const media = setup();
      const onError = vi.fn();

      media.addEventListener('error', onError);
      await loadMetadata(media, emit);
      emit('error', { severity: 'fatal', code: PlayerErrorCode.CONNECTION_LOST, message: 'connection lost' });
      emit('error', { severity: 'fatal', code: PlayerErrorCode.VIDEO_DECODE_ERROR, message: 'decode failed' });

      expect(onError).toHaveBeenCalledOnce();
      expect(media.error?.code).toBe(MediaError.MEDIA_ERR_NETWORK);
    });

    it('reports a refused catalog, which playa announces after load resolves, as source not supported', async () => {
      const emit = stubPlaya();
      const media = setup();
      const onError = vi.fn();

      media.addEventListener('error', onError);
      media.source = SOURCE;
      await flush();
      emit('error', { severity: 'fatal', code: PlayerErrorCode.SUBSCRIPTION_REFUSED, message: 'catalog refused' });

      expect(onError).toHaveBeenCalledOnce();
      expect(media.error?.code).toBe(MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED);
    });

    it('reports a fatal CMAF_INIT_INVALID before the first frame as source not supported', async () => {
      const emit = stubPlaya();
      const media = setup();

      await loadMetadata(media, emit);
      failPlaya(emit, PlayerErrorCode.CMAF_INIT_INVALID);

      expect(media.error?.code).toBe(MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED);
    });

    it('reports a fatal CMAF_INIT_INVALID after the first frame as a decode error, and play() then does not reject', async () => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);
      failPlaya(emit, PlayerErrorCode.CMAF_INIT_INVALID);

      expect(media.error).toMatchObject({
        code: MediaError.MEDIA_ERR_DECODE,
        data: { playaErrorCode: PlayerErrorCode.CMAF_INIT_INVALID },
      });
      await expect(media.play()).resolves.toBeUndefined();
    });

    it('reports a CMAF_INIT_INVALID during a stall as a decode error', async () => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);
      emit('stall', STALL);
      failPlaya(emit, PlayerErrorCode.CMAF_INIT_INVALID);

      expect(media.error?.code).toBe(MediaError.MEDIA_ERR_DECODE);
    });

    it('warns once when Playa reports a fatal error before it rejects the load', async () => {
      const emit = stubPlaya();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const media = setup();

      vi.spyOn(Player.prototype, 'load').mockImplementation(async () => {
        emit('error', { severity: 'fatal', code: PlayerErrorCode.CATALOG_LOAD_FAILED, message: 'catalog not sent' });
        throw new Error('catalog not sent');
      });
      media.source = SOURCE;
      await flush();

      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('0x1205'));
    });

    it('keeps a catalog subscription that failed to send, which playa announces before it rejects the load', async () => {
      const emit = stubPlaya();
      const media = setup();
      const onError = vi.fn();

      vi.spyOn(Player.prototype, 'load').mockImplementation(async () => {
        emit('error', { severity: 'fatal', code: PlayerErrorCode.CATALOG_LOAD_FAILED, message: 'catalog not sent' });
        throw new Error('catalog not sent');
      });
      media.addEventListener('error', onError);
      media.source = SOURCE;
      await flush();

      expect(onError).toHaveBeenCalledOnce();
      expect(media.error).toMatchObject({
        code: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED,
        data: { playaErrorCode: PlayerErrorCode.CATALOG_LOAD_FAILED },
      });
    });

    it('fails an unsupported browser before building a Player', async () => {
      const media = setup();
      const loadstart = vi.fn();
      const onError = vi.fn();

      const support = { ...Player.checkSupport(), supported: false, reason: 'No decoder available' };

      vi.spyOn(Player, 'checkSupport').mockReturnValue(support);
      media.addEventListener('loadstart', loadstart);
      media.addEventListener('error', onError);
      media.source = SOURCE;
      await flush();

      expect(onError).toHaveBeenCalledOnce();
      expect(media.error).toMatchObject({
        code: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED,
        fatal: true,
        message: MediaError.defaultMessages[MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED],
        data: { support },
      });
      expect(loadstart).not.toHaveBeenCalled();
      expect(media.engine).toBeNull();
      await expect(media.play()).rejects.toThrow(expect.objectContaining({ name: 'NotSupportedError' }));
    });

    it.each([
      { page: 'without WebTransport', webTransport: false, secure: true },
      { page: 'on an insecure page', webTransport: true, secure: false },
    ])(
      'fails a browser $page as source not supported, though it has WebSocket and a decoder',
      async ({ webTransport, secure }) => {
        vi.mocked(Player.checkSupport).mockRestore();
        vi.stubGlobal('VideoDecoder', class {});
        vi.stubGlobal('WebTransport', webTransport ? class {} : undefined);
        vi.stubGlobal('isSecureContext', secure);

        const media = setup();
        const loadstart = vi.fn();

        media.addEventListener('loadstart', loadstart);
        media.source = SOURCE;
        await flush();

        expect(media.error).toMatchObject({
          code: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED,
          fatal: true,
          data: {
            support: {
              supported: false,
              transport: 'websocket',
              decoder: 'webcodecs',
            },
          },
        });
        expect(loadstart).not.toHaveBeenCalled();
        expect(media.engine).toBeNull();
      }
    );

    it('ends the seek with seeked on a recoverable SEEK_FAILED, as Playa plays on', async () => {
      const emit = stubPlaya();
      const media = setup();

      stubTimeline();
      stubSeek(emit);
      await startPlaying(media, emit);
      media.currentTime = 5;

      expect(media.seeking).toBe(true);

      emit('error', { severity: 'recoverable', code: PlayerErrorCode.SEEK_FAILED, message: 'Seek failed' });
      await nextEvent(media, 'seeked');

      expect(media.seeking).toBe(false);
      expect(media.error).toBeNull();
    });

    it('fires one seeked when Playa reports the failed seek more than once', async () => {
      const emit = stubPlaya();
      const media = setup();

      stubTimeline();
      stubSeek(emit);
      await startPlaying(media, emit);
      media.currentTime = 5;
      await flush();

      expect(media.seeking).toBe(true);

      const events = recordEvents(media, ['seeked']);

      for (let i = 0; i < 3; i++) {
        emit('error', { severity: 'recoverable', code: PlayerErrorCode.SEEK_FAILED, message: 'Seek failed' });
      }

      await flush();

      expect(events).toEqual(['seeked']);
    });

    it('ignores SEEK_FAILED once the seek has landed', async () => {
      const emit = stubPlaya();
      const media = setup();

      stubTimeline();
      stubSeek(emit);
      await startPlaying(media, emit);
      media.currentTime = 5;
      emit('seeked', { currentTime: 5_000 });
      await nextEvent(media, 'seeked');

      const events = recordEvents(media, ['seeked']);

      emit('error', { severity: 'recoverable', code: PlayerErrorCode.SEEK_FAILED, message: 'Seek failed' });
      await flush();

      expect(events).toEqual([]);
    });

    it('fires one seeked when a landed seek fails while a later seek prepares', async () => {
      const emit = stubPlaya();
      const media = setup();

      stubTimeline();
      stubSeek(emit);
      await startPlaying(media, emit);
      media.currentTime = 5;
      emit('seeked', { currentTime: 5_000 });
      await nextEvent(media, 'seeked');

      const events = recordEvents(media, ['seeking', 'seeked']);

      media.currentTime = 4;
      emit('error', { severity: 'recoverable', code: PlayerErrorCode.SEEK_FAILED, message: 'Seek failed' });
      emit('seeked', { currentTime: 4_000 });
      await flush();

      expect(events).toEqual(['seeking', 'seeked']);
    });

    it('fires no seeked for a SEEK_FAILED of a source replaced before it settles', async () => {
      const emit = stubPlaya();
      const media = setup();

      stubTimeline();
      stubSeek(emit);
      await startPlaying(media, emit);
      media.currentTime = 5;

      const events = recordEvents(media, ['seeked']);

      emit('error', { severity: 'recoverable', code: PlayerErrorCode.SEEK_FAILED, message: 'Seek failed' });
      media.load();
      await flush();

      expect(events).toEqual([]);
    });

    it('ends the seek on a fatal error', async () => {
      const emit = stubPlaya();
      const media = setup();

      stubTimeline();
      stubSeek(emit);
      await startPlaying(media, emit);
      media.currentTime = 5;

      expect(media.seeking).toBe(true);

      emit('error', { severity: 'fatal', code: 1, message: 'Session lost' });

      expect(media.seeking).toBe(false);
      expect(media.error).toMatchObject({ data: { playaErrorCode: 1 } });
    });

    it('keeps the seek going through any other recoverable error', async () => {
      const emit = stubPlaya();
      const media = setup();

      stubTimeline();
      stubSeek(emit);
      await startPlaying(media, emit);
      media.currentTime = 5;
      emit('error', { severity: 'recoverable', code: PlayerErrorCode.REQUEST_FAILED, message: 'Retrying' });
      await flush();

      expect(media.seeking).toBe(true);
      expect(media.error).toBeNull();
    });
  });

  describe('reconnect', () => {
    const LOST = { severity: 'fatal', code: PlayerErrorCode.CONNECTION_LOST, message: 'Session closed' } as const;
    const READY = { isLive: true, levels: [], audioTracks: [] };
    const ATTEMPT_EVENTS = ['emptied', 'waiting', 'loadstart', 'play', 'playing', 'pause', 'error'];

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    async function playLive(emit: ReturnType<typeof stubPlaya>, reconnect: OpenMoqAdapter['reconnect'] = true) {
      const media = setup();
      const play = vi.spyOn(Player.prototype, 'play').mockImplementation(noop);

      media.reconnect = reconnect;
      await startPlaying(media, emit);

      return { media, play };
    }

    async function failWhilePaused(
      emit: ReturnType<typeof stubPlaya>,
      {
        reconnect = true,
        code = PlayerErrorCode.CONNECTION_LOST,
      }: { reconnect?: OpenMoqAdapter['reconnect']; code?: number } = {}
    ) {
      const media = setup();
      const play = vi.spyOn(Player.prototype, 'play').mockImplementation(noop);

      media.reconnect = reconnect;
      await playThenPause(media, emit);
      await failCurrentPlayer(emit, code);

      return { media, play };
    }

    async function failCurrentPlayer(
      emit: ReturnType<typeof stubPlaya>,
      code: number = PlayerErrorCode.CONNECTION_LOST
    ) {
      emit('error', { ...LOST, code });
      await vi.advanceTimersByTimeAsync(0);
    }

    function stubPlayerPause(emit: ReturnType<typeof stubPlaya>) {
      return vi.spyOn(Player.prototype, 'pause').mockImplementation(() => {
        vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('paused');
        emit('pause', {});
      });
    }

    function loadAttempt(emit: ReturnType<typeof stubPlaya>, { firstFrame = true } = {}) {
      emit('statechange', { state: 'loading' });
      emit('ready', READY);

      if (firstFrame) emit('playing', {});
    }

    describe('when off', () => {
      it('fails at once on a fatal error, as by default', async () => {
        const emit = stubPlaya();
        const media = setup();

        await startPlaying(media, emit);

        const events = recordEvents(media, ATTEMPT_EVENTS);

        await failCurrentPlayer(emit);
        await vi.advanceTimersByTimeAsync(60_000);

        expect(events).toEqual(['error']);
        expect(playerOptions).toHaveLength(1);
      });
    });

    it.each([
      ['CONNECTION_LOST', PlayerErrorCode.CONNECTION_LOST],
      ['CONTROL_STREAM_LOST', PlayerErrorCode.CONTROL_STREAM_LOST],
      ['MEDIA_STARVED', PlayerErrorCode.MEDIA_STARVED],
      ['MEDIA_ELEMENT_WEDGED', PlayerErrorCode.MEDIA_ELEMENT_WEDGED],
      ['MEDIA_GAP_UNRECOVERABLE', PlayerErrorCode.MEDIA_GAP_UNRECOVERABLE],
      ['VIDEO_DECODE_ERROR', PlayerErrorCode.VIDEO_DECODE_ERROR],
      ['AUDIO_DECODE_ERROR', PlayerErrorCode.AUDIO_DECODE_ERROR],
      ['SEEK_FAILED', PlayerErrorCode.SEEK_FAILED],
    ])(
      'replaces the Player after a fatal %s on a playing live stream, and resumes on its first frame',
      async (_name, code) => {
        const emit = stubPlaya();
        const { media, play } = await playLive(emit);
        const dead = media.engine;
        const destroy = vi.spyOn(Player.prototype, 'destroy');
        const events = recordEvents(media, ATTEMPT_EVENTS);

        await failCurrentPlayer(emit, code);
        media.volume = 0.5;

        expect(events).toEqual(['emptied', 'waiting']);
        expect(destroy.mock.contexts).toEqual([dead]);
        expect(media.engine).toBeNull();
        expect(media.error).toBeNull();
        expect(media.paused).toBe(false);
        expect(media.currentSrc).toBe(SOURCE.url);

        await vi.advanceTimersByTimeAsync(999);

        expect(playerOptions).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1);

        expect(events).toEqual(['emptied', 'waiting', 'loadstart']);
        expect(playerOptions[1]).toEqual({ ...playerOptions[0], volume: 0.5 });
        expect(play).toHaveBeenCalledOnce();
        expect(media.currentSrc).toBe(SOURCE.url);

        loadAttempt(emit);

        expect(events).toEqual(['emptied', 'waiting', 'loadstart', 'playing']);
        expect(media.readyState).toBe(MediaReadyState.HAVE_ENOUGH_DATA);
        expect(media.error).toBeNull();
      }
    );

    it.each([
      ['CODEC_UNSUPPORTED', PlayerErrorCode.CODEC_UNSUPPORTED, MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED],
      ['SUBSCRIPTION_REFUSED', PlayerErrorCode.SUBSCRIPTION_REFUSED, MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED],
      ['CATALOG_PARSE_ERROR', PlayerErrorCode.CATALOG_PARSE_ERROR, MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED],
      ['CMAF_INIT_INVALID', PlayerErrorCode.CMAF_INIT_INVALID, MediaError.MEDIA_ERR_DECODE],
      ['DATA_STREAM_RESET', PlayerErrorCode.DATA_STREAM_RESET, MediaError.MEDIA_ERR_NETWORK],
    ])('fails at once on a fatal %s, which a new session cannot fix', async (_name, code, mediaErrorCode) => {
      const emit = stubPlaya();
      const { media } = await playLive(emit);
      const events = recordEvents(media, ATTEMPT_EVENTS);

      await failCurrentPlayer(emit, code);

      expect(events).toEqual(['error']);
      expect(media.error?.code).toBe(mediaErrorCode);
      expect(media.error?.data).toEqual({ playaErrorCode: code, message: 'Session closed' });
    });

    it('resumes audio-only LOC once the new Player has its catalog, as it never reports a first frame', async () => {
      const emit = stubPlaya();
      const { media, play } = await playLive(emit);

      vi.spyOn(Player.prototype, 'activeMediaType', 'get').mockReturnValue('canvas');
      vi.spyOn(Player.prototype, 'levels', 'get').mockReturnValue([]);
      await failCurrentPlayer(emit);

      const playing = media.play();

      await vi.advanceTimersByTimeAsync(1_000);
      loadAttempt(emit, { firstFrame: false });
      await vi.advanceTimersByTimeAsync(15_000);

      await expect(playing).resolves.toBeUndefined();
      expect(play).toHaveBeenCalledOnce();
      expect(playerOptions).toHaveLength(2);
      expect(media.engine).not.toBeNull();
      expect(media.error).toBeNull();
      expect(media.paused).toBe(false);
    });

    it('fails at once on a fatal error before the first load reaches its metadata', async () => {
      const emit = stubPlaya();
      const media = setup();
      const onError = vi.fn();

      media.reconnect = true;
      media.addEventListener('error', onError);
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');
      await failCurrentPlayer(emit);

      expect(onError).toHaveBeenCalledOnce();
      expect(playerOptions).toHaveLength(1);
    });

    it('fails at once on an on-demand stream', async () => {
      stubCatalog([ON_DEMAND_TRACK]);

      const emit = stubPlaya();
      const { media } = await playLive(emit);
      const events = recordEvents(media, ATTEMPT_EVENTS);

      await failCurrentPlayer(emit);

      expect(events).toEqual(['error']);
    });

    it('ignores what the dead Player reports before it is released, and starts no second outage', async () => {
      const emit = stubPlaya();
      const { media } = await playLive(emit);
      const events = recordEvents(media, [...ATTEMPT_EVENTS, 'timeupdate', 'canplay']);

      emit('error', LOST);
      emit('stall', STALL);
      emit('playing', {});
      emit('error', { ...LOST, code: PlayerErrorCode.CONTROL_STREAM_LOST });
      await vi.advanceTimersByTimeAsync(1_000);

      expect(events).toEqual(['emptied', 'waiting', 'loadstart']);
      expect(playerOptions).toHaveLength(2);
    });

    it("ignores the dead Player's load rejecting once an attempt has started", async () => {
      const emit = stubPlaya();
      const loads = deferLoads();
      const { media } = await playLive(emit);
      const onError = vi.fn();

      media.addEventListener('error', onError);
      await failCurrentPlayer(emit);
      await vi.advanceTimersByTimeAsync(1_000);

      const attempt = media.engine;

      loads[0]!.reject(new Error('Session closed'));
      await vi.advanceTimersByTimeAsync(0);

      expect(media.engine).toBe(attempt);
      expect(onError).not.toHaveBeenCalled();
    });

    it('waits 1, 2, 4, 8, 8 and 8 s before the attempts, each failing on a rejected load', async () => {
      const emit = stubPlaya();
      const { media } = await playLive(emit);
      const loads = deferLoads();

      await failCurrentPlayer(emit);

      for (const [index, wait] of [1_000, 2_000, 4_000, 8_000, 8_000, 8_000].entries()) {
        await vi.advanceTimersByTimeAsync(wait - 1);

        expect(playerOptions).toHaveLength(index + 1);

        await vi.advanceTimersByTimeAsync(1);

        expect(playerOptions).toHaveLength(index + 2);

        loads[index]!.reject(new Error('Relay unreachable'));
        await vi.advanceTimersByTimeAsync(0);
      }

      expect(media.error).not.toBeNull();
    });

    it('jitters each wait by up to 20%', async () => {
      const emit = stubPlaya();

      await playLive(emit);
      vi.mocked(Math.random).mockReturnValue(0);
      await failCurrentPlayer(emit);
      await vi.advanceTimersByTimeAsync(799);

      expect(playerOptions).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1);

      expect(playerOptions).toHaveLength(2);
    });

    it('fails an attempt that has not played after 15 s, and builds the next one after its wait', async () => {
      const emit = stubPlaya();
      const { media } = await playLive(emit);

      deferLoads();
      await failCurrentPlayer(emit);
      await vi.advanceTimersByTimeAsync(1_000);

      const attempt = media.engine;

      await vi.advanceTimersByTimeAsync(14_999);

      expect(media.engine).toBe(attempt);

      await vi.advanceTimersByTimeAsync(1);

      expect(media.engine).toBeNull();

      await vi.advanceTimersByTimeAsync(2_000);

      expect(playerOptions).toHaveLength(3);
    });

    it('fails an attempt on a fatal error after its catalog, before its first frame', async () => {
      const emit = stubPlaya();
      const { media } = await playLive(emit);

      await failCurrentPlayer(emit);
      await vi.advanceTimersByTimeAsync(1_000);
      loadAttempt(emit, { firstFrame: false });
      emit('error', LOST);

      expect(media.engine).toBeNull();
      expect(media.error).toBeNull();

      await vi.advanceTimersByTimeAsync(2_000);

      expect(playerOptions).toHaveLength(3);
    });

    it("counts a Player's fatal error and its rejected load as one failed attempt", async () => {
      const emit = stubPlaya();

      await playLive(emit);

      const loads = deferLoads();

      await failCurrentPlayer(emit);
      await vi.advanceTimersByTimeAsync(1_000);
      emit('error', { ...LOST, code: PlayerErrorCode.LOAD_FAILED });
      loads[0]!.reject(new Error('Load failed'));
      await vi.advanceTimersByTimeAsync(1_999);

      expect(playerOptions).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(1);

      expect(playerOptions).toHaveLength(3);
    });

    it.each([
      { settle: 'resolves', end: (load: PublicPromise<void>) => load.resolve() },
      { settle: 'rejects', end: (load: PublicPromise<void>) => load.reject(new Error('Session closed')) },
    ])('ignores a timed-out attempt whose load $settle once the next one has started', async ({ end }) => {
      const emit = stubPlaya();
      const { media, play } = await playLive(emit);
      const loads = deferLoads();

      await failCurrentPlayer(emit);
      await vi.advanceTimersByTimeAsync(1_000 + 15_000 + 2_000);

      const current = media.engine;

      end(loads[0]!);
      await vi.advanceTimersByTimeAsync(0);

      expect(media.engine).toBe(current);
      expect(media.error).toBeNull();
      expect(play).not.toHaveBeenCalled();

      loads[1]!.resolve();
      await vi.advanceTimersByTimeAsync(0);

      expect(play).toHaveBeenCalledOnce();
    });

    it('keeps retrying when an attempt is refused, as the publisher may not be back yet', async () => {
      const emit = stubPlaya();
      const { media } = await playLive(emit);

      await failCurrentPlayer(emit);
      await vi.advanceTimersByTimeAsync(1_000);
      emit('error', { ...LOST, code: PlayerErrorCode.SUBSCRIPTION_REFUSED });
      await vi.advanceTimersByTimeAsync(2_000);

      expect(playerOptions).toHaveLength(3);
      expect(media.error).toBeNull();
    });

    it("stops at once when an attempt fails in a way a retry cannot fix, with the outage's error", async () => {
      const emit = stubPlaya();
      const { media } = await playLive(emit);
      const onError = vi.fn();

      media.addEventListener('error', onError);
      await failCurrentPlayer(emit);
      await vi.advanceTimersByTimeAsync(1_000);
      emit('error', { severity: 'fatal', code: PlayerErrorCode.CODEC_UNSUPPORTED, message: 'Codec unsupported' });

      expect(onError).toHaveBeenCalledOnce();
      expect(media.engine).toBeNull();
      expect(media.error).toMatchObject({
        code: MediaError.MEDIA_ERR_NETWORK,
        data: {
          playaErrorCode: PlayerErrorCode.CONNECTION_LOST,
          reconnectAttempts: 1,
          lastFailure: { playaErrorCode: PlayerErrorCode.CODEC_UNSUPPORTED, message: 'Codec unsupported' },
        },
      });
    });

    describe('giving up', () => {
      it('reports one network error after 6 failed attempts, with what was tried, and no emptied', async () => {
        const emit = stubPlaya();
        const { media } = await playLive(emit);

        deferLoads();
        await failCurrentPlayer(emit);

        const events = recordEvents(media, ATTEMPT_EVENTS);

        await vi.advanceTimersByTimeAsync(31_000 + 6 * 15_000);

        expect(events.filter((type) => type !== 'loadstart')).toEqual(['error']);
        expect(events.filter((type) => type === 'loadstart')).toHaveLength(6);
        expect(media.engine).toBeNull();
        expect(media.currentSrc).toBe(SOURCE.url);
        expect(media.paused).toBe(false);
        expect(media.error).toMatchObject({
          code: MediaError.MEDIA_ERR_NETWORK,
          fatal: true,
          message: MediaError.defaultMessages[MediaError.MEDIA_ERR_NETWORK],
          data: {
            playaErrorCode: PlayerErrorCode.CONNECTION_LOST,
            message: 'Session closed',
            reconnectAttempts: 6,
            lastFailure: { timedOut: true },
          },
        });

        await vi.advanceTimersByTimeAsync(60_000);

        expect(playerOptions).toHaveLength(7);
      });

      it("reports the outage's code when the last attempt failed the same way", async () => {
        const emit = stubPlaya();
        const { media } = await playLive(emit, { attempts: 1 });

        await failCurrentPlayer(emit, PlayerErrorCode.VIDEO_DECODE_ERROR);
        await vi.advanceTimersByTimeAsync(1_000);
        loadAttempt(emit, { firstFrame: false });
        emit('error', { ...LOST, code: PlayerErrorCode.MEDIA_ELEMENT_WEDGED });

        expect(media.error).toMatchObject({
          code: MediaError.MEDIA_ERR_DECODE,
          data: {
            playaErrorCode: PlayerErrorCode.VIDEO_DECODE_ERROR,
            reconnectAttempts: 1,
            lastFailure: { playaErrorCode: PlayerErrorCode.MEDIA_ELEMENT_WEDGED },
          },
        });
      });

      it.each([
        ['network', PlayerErrorCode.CONNECTION_LOST],
        ['decode', PlayerErrorCode.MEDIA_ELEMENT_WEDGED],
      ])('lets play() and pause() toggle paused after a %s error, as after metadata', async (_name, code) => {
        const emit = stubPlaya();
        const { media } = await playLive(emit, { attempts: 0 });

        await failCurrentPlayer(emit, code);

        expect(media.error?.data).toMatchObject({ reconnectAttempts: 0 });

        const events = recordEvents(media, ['play', 'pause', 'waiting']);

        media.pause();
        const playing = media.play();
        let settled = false;

        playing.then(
          () => (settled = true),
          () => (settled = true)
        );
        await vi.advanceTimersByTimeAsync(0);

        expect(settled).toBe(false);
        expect(events).toEqual(['pause', 'play', 'waiting']);
        expect(media.paused).toBe(false);

        media.pause();

        await expect(playing).rejects.toThrow(expect.objectContaining({ name: 'AbortError' }));
      });

      it.each([
        { gap: '30 s', gapMs: 30_000 },
        { gap: '10 s', gapMs: 10_000 },
      ])(
        'reports the error at once, capped, on the sixth outage within 10 minutes, each $gap after a reconnect',
        async ({ gapMs }) => {
          const emit = stubPlaya();
          const { media } = await playLive(emit);

          for (let outage = 0; outage < 5; outage++) {
            await failCurrentPlayer(emit);
            await vi.advanceTimersByTimeAsync(10_000);
            loadAttempt(emit);
            await vi.advanceTimersByTimeAsync(gapMs);
          }

          expect(media.error).toBeNull();

          await failCurrentPlayer(emit);

          expect(media.error).toMatchObject({
            code: MediaError.MEDIA_ERR_NETWORK,
            data: { playaErrorCode: PlayerErrorCode.CONNECTION_LOST, reconnectAttempts: 0, capped: true },
          });
          expect(media.error?.data).not.toHaveProperty('lastFailure');
          expect(playerOptions).toHaveLength(6);
        }
      );

      it('lets an outage more than 10 minutes after the first through', async () => {
        const emit = stubPlaya();
        const { media } = await playLive(emit);

        for (let outage = 0; outage < 5; outage++) {
          await failCurrentPlayer(emit);
          await vi.advanceTimersByTimeAsync(1_000);
          loadAttempt(emit);
          await vi.advanceTimersByTimeAsync(130_000);
        }

        await failCurrentPlayer(emit);

        expect(media.error).toBeNull();
      });
    });

    describe('budget', () => {
      it('starts again from the first wait for an outage 30 s after a success', async () => {
        const emit = stubPlaya();
        const { media } = await playLive(emit, { attempts: 2 });

        await failCurrentPlayer(emit);
        await vi.advanceTimersByTimeAsync(1_000 + 15_000 + 2_000);
        loadAttempt(emit);
        await vi.advanceTimersByTimeAsync(30_000);
        await failCurrentPlayer(emit);
        await vi.advanceTimersByTimeAsync(1_000);

        expect(playerOptions).toHaveLength(4);
        expect(media.error).toBeNull();
      });

      it('carries the attempts used into an outage within 30 s of a success', async () => {
        const emit = stubPlaya();
        const { media } = await playLive(emit, { attempts: 2 });

        await failCurrentPlayer(emit);
        await vi.advanceTimersByTimeAsync(1_000 + 15_000 + 2_000);
        loadAttempt(emit);
        await vi.advanceTimersByTimeAsync(10_000);
        await failCurrentPlayer(emit);

        expect(media.error?.data).toMatchObject({ reconnectAttempts: 2 });
        expect(playerOptions).toHaveLength(3);
      });

      it('starts again for a new source', async () => {
        const emit = stubPlaya();
        const { media } = await playLive(emit, { attempts: 1 });

        await failCurrentPlayer(emit);
        await vi.advanceTimersByTimeAsync(1_000);
        loadAttempt(emit);
        media.load();
        await nextEvent(media, 'loadstart');
        loadAttempt(emit);
        await failCurrentPlayer(emit);
        await vi.advanceTimersByTimeAsync(1_000);

        expect(playerOptions).toHaveLength(4);
        expect(media.error).toBeNull();
      });

      it('keeps the attempts used when set again to an equal options object', async () => {
        const emit = stubPlaya();
        const { media } = await playLive(emit, { attempts: 2 });

        deferLoads();
        await failCurrentPlayer(emit);
        await vi.advanceTimersByTimeAsync(1_000 + 15_000);
        media.reconnect = { attempts: 2 };
        await vi.advanceTimersByTimeAsync(2_000 + 15_000);

        expect(media.error?.data).toMatchObject({ reconnectAttempts: 2 });
        expect(playerOptions).toHaveLength(3);
      });

      it('takes the attempts, waits and attempt timeout from an options object', async () => {
        const emit = stubPlaya();
        const { media } = await playLive(emit, { attempts: 2, delaysMs: [100], attemptTimeoutMs: 500 });

        deferLoads();
        await failCurrentPlayer(emit);
        await vi.advanceTimersByTimeAsync(100);

        expect(playerOptions).toHaveLength(2);

        await vi.advanceTimersByTimeAsync(500 + 100);

        expect(playerOptions).toHaveLength(3);

        await vi.advanceTimersByTimeAsync(500);

        expect(media.error?.data).toMatchObject({ reconnectAttempts: 2, lastFailure: { timedOut: true } });
      });

      it('reports the error at once when turned off during an outage', async () => {
        const emit = stubPlaya();
        const { media } = await playLive(emit);
        const events = recordEvents(media, ATTEMPT_EVENTS);

        await failCurrentPlayer(emit);
        await vi.advanceTimersByTimeAsync(1_000);
        media.reconnect = false;

        expect(events).toEqual(['emptied', 'waiting', 'loadstart', 'error']);
        expect(media.engine).toBeNull();
        expect(media.error?.data).toMatchObject({ reconnectAttempts: 1, lastFailure: undefined });

        await vi.advanceTimersByTimeAsync(60_000);

        expect(playerOptions).toHaveLength(2);
      });
    });

    describe('right after a reconnect', () => {
      async function reconnectPausedCmaf(
        emit: ReturnType<typeof stubPlaya>,
        options?: Parameters<typeof failWhilePaused>[1]
      ) {
        vi.spyOn(Player.prototype, 'activeMediaType', 'get').mockReturnValue('video');

        const { media } = await failWhilePaused(emit, options);

        vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('loading');
        await vi.advanceTimersByTimeAsync(1_000);
        loadAttempt(emit, { firstFrame: false });

        return media;
      }

      it.each([
        { name: 'ALL_TRACKS_REFUSED', code: PlayerErrorCode.ALL_TRACKS_REFUSED, after: 1_000 },
        { name: 'CMAF_INIT_TIMEOUT', code: PlayerErrorCode.CMAF_INIT_TIMEOUT, after: 10_000 },
      ])(
        'counts a publisher that never comes back, each attempt ending in $name, as one outage of 6 attempts',
        async ({ code, after }) => {
          const emit = stubPlaya();
          const media = await reconnectPausedCmaf(emit);

          for (const wait of [2_000, 4_000, 8_000, 8_000, 8_000]) {
            await vi.advanceTimersByTimeAsync(after);
            await failCurrentPlayer(emit, code);
            await vi.advanceTimersByTimeAsync(wait);
            loadAttempt(emit, { firstFrame: false });
          }

          expect(media.error).toBeNull();

          await vi.advanceTimersByTimeAsync(after);
          await failCurrentPlayer(emit, code);

          expect(media.error).toMatchObject({
            code: MediaError.MEDIA_ERR_NETWORK,
            data: {
              playaErrorCode: PlayerErrorCode.CONNECTION_LOST,
              message: 'Session closed',
              reconnectAttempts: 6,
              lastFailure: { playaErrorCode: code, message: 'Session closed' },
            },
          });
          expect(media.error?.data).not.toHaveProperty('capped');
          expect(playerOptions).toHaveLength(7);
        }
      );

      it('reports a network error when a smaller budget runs out right after a reconnect from a decode error', async () => {
        const emit = stubPlaya();
        const media = await reconnectPausedCmaf(emit, {
          reconnect: { attempts: 2 },
          code: PlayerErrorCode.VIDEO_DECODE_ERROR,
        });

        await vi.advanceTimersByTimeAsync(10_000);
        await failCurrentPlayer(emit, PlayerErrorCode.CMAF_INIT_TIMEOUT);
        await vi.advanceTimersByTimeAsync(2_000);
        loadAttempt(emit, { firstFrame: false });
        await vi.advanceTimersByTimeAsync(10_000);
        await failCurrentPlayer(emit, PlayerErrorCode.CMAF_INIT_TIMEOUT);

        expect(media.error).toMatchObject({
          code: MediaError.MEDIA_ERR_NETWORK,
          data: {
            playaErrorCode: PlayerErrorCode.VIDEO_DECODE_ERROR,
            reconnectAttempts: 2,
            lastFailure: { playaErrorCode: PlayerErrorCode.CMAF_INIT_TIMEOUT },
          },
        });
        expect(playerOptions).toHaveLength(3);
      });

      it('leaves 4 more outages within 10 minutes after one that took 4 attempts', async () => {
        const emit = stubPlaya();
        const media = await reconnectPausedCmaf(emit);

        for (const wait of [2_000, 4_000, 8_000]) {
          await vi.advanceTimersByTimeAsync(10_000);
          await failCurrentPlayer(emit, PlayerErrorCode.CMAF_INIT_TIMEOUT);
          await vi.advanceTimersByTimeAsync(wait);
          loadAttempt(emit, { firstFrame: false });
        }

        for (let outage = 0; outage < 4; outage++) {
          await vi.advanceTimersByTimeAsync(30_000);
          await failCurrentPlayer(emit);
          await vi.advanceTimersByTimeAsync(1_000);
          loadAttempt(emit, { firstFrame: false });
        }

        expect(media.error).toBeNull();

        await vi.advanceTimersByTimeAsync(30_000);
        await failCurrentPlayer(emit);

        expect(media.error?.data).toMatchObject({ capped: true });
      });

      it('reports a refusal 30 s after a reconnect at once', async () => {
        const emit = stubPlaya();
        const media = await reconnectPausedCmaf(emit);

        await vi.advanceTimersByTimeAsync(30_000);
        await failCurrentPlayer(emit, PlayerErrorCode.ALL_TRACKS_REFUSED);

        expect(media.error).toMatchObject({
          code: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED,
          data: { playaErrorCode: PlayerErrorCode.ALL_TRACKS_REFUSED },
        });
        expect(playerOptions).toHaveLength(2);
      });

      it('reports a refusal at once after a new source, even within 30 s of a reconnect', async () => {
        const emit = stubPlaya();
        const media = await reconnectPausedCmaf(emit);

        media.load();
        await nextEvent(media, 'loadstart');
        loadAttempt(emit, { firstFrame: false });
        await failCurrentPlayer(emit, PlayerErrorCode.ALL_TRACKS_REFUSED);

        expect(media.error?.data).toMatchObject({ playaErrorCode: PlayerErrorCode.ALL_TRACKS_REFUSED });
        expect(playerOptions).toHaveLength(3);
      });
    });

    describe('paused intent', () => {
      it('comes back paused, without play(), once the new Player has its catalog, and keeps the edge moving', async () => {
        const emit = stubPlaya();
        const { media, play } = await failWhilePaused(emit);
        const events = recordEvents(media, [...ATTEMPT_EVENTS, 'progress']);

        await vi.advanceTimersByTimeAsync(1_000);
        loadAttempt(emit, { firstFrame: false });
        await vi.advanceTimersByTimeAsync(1_000);

        expect(events).toEqual(['loadstart', 'progress']);
        expect(play).not.toHaveBeenCalled();
        expect(media.paused).toBe(true);

        await vi.advanceTimersByTimeAsync(15_000);

        expect(media.engine).not.toBeNull();
        expect(playerOptions).toHaveLength(2);
      });

      it('stops the resume but not the retries on pause()', async () => {
        const emit = stubPlaya();
        const { media, play } = await playLive(emit);
        const events = recordEvents(media, ATTEMPT_EVENTS);

        await failCurrentPlayer(emit);
        media.pause();
        await vi.advanceTimersByTimeAsync(1_000);
        loadAttempt(emit, { firstFrame: false });

        expect(events).toEqual(['emptied', 'waiting', 'pause', 'loadstart']);
        expect(play).not.toHaveBeenCalled();
        expect(media.paused).toBe(true);
      });

      it('ends the outage on LOC on pause() after the catalog and before the first frame, and plays at live next', async () => {
        const emit = stubPlaya();
        const seek = stubSeek(emit);

        stubTimeline({ endMs: 42_500 });

        const { media, play } = await playLive(emit);

        vi.spyOn(Player.prototype, 'activeMediaType', 'get').mockReturnValue('canvas');
        vi.spyOn(Player.prototype, 'levels', 'get').mockReturnValue([level(0, 'video')]);
        stubPlayerPause(emit);
        await failCurrentPlayer(emit);
        await vi.advanceTimersByTimeAsync(1_000);
        loadAttempt(emit, { firstFrame: false });
        media.pause();
        await vi.advanceTimersByTimeAsync(15_000);

        expect(playerOptions).toHaveLength(2);
        expect(media.engine).not.toBeNull();
        expect(media.error).toBeNull();
        expect(media.paused).toBe(true);

        play.mockClear();
        await media.play();

        expect(play).toHaveBeenCalledOnce();
        expect(seek).not.toHaveBeenCalled();
      });

      it('keeps the outage on CMAF on pause() after the catalog, so its first-frame timeout leads to a later attempt', async () => {
        const emit = stubPlaya();
        const { media } = await playLive(emit);

        stubPlayerPause(emit);
        await failCurrentPlayer(emit);

        const events = recordEvents(media, ATTEMPT_EVENTS);

        await vi.advanceTimersByTimeAsync(1_000);
        loadAttempt(emit, { firstFrame: false });
        media.pause();
        await vi.advanceTimersByTimeAsync(10_000);
        await failCurrentPlayer(emit, PlayerErrorCode.CMAF_INIT_TIMEOUT);
        await vi.advanceTimersByTimeAsync(2_500);
        vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('loading');
        loadAttempt(emit, { firstFrame: false });
        await vi.advanceTimersByTimeAsync(15_000);

        expect(events).toEqual(['loadstart', 'pause', 'loadstart']);
        expect(playerOptions).toHaveLength(3);
        expect(media.engine).not.toBeNull();
        expect(media.error).toBeNull();
        expect(media.paused).toBe(true);
      });

      it('ends the outage on LOC on pause() before the catalog, and plays at live next', async () => {
        const emit = stubPlaya();
        const seek = stubSeek(emit);

        stubTimeline({ endMs: 42_500 });

        const { media, play } = await playLive(emit);

        vi.spyOn(Player.prototype, 'activeMediaType', 'get').mockReturnValue('canvas');
        vi.spyOn(Player.prototype, 'levels', 'get').mockReturnValue([level(0, 'video')]);
        stubPlayerPause(emit);
        await failCurrentPlayer(emit);
        await vi.advanceTimersByTimeAsync(1_000);

        expect(play).toHaveBeenCalledOnce();

        media.pause();
        loadAttempt(emit, { firstFrame: false });
        await vi.advanceTimersByTimeAsync(15_000);

        expect(playerOptions).toHaveLength(2);
        expect(media.engine).not.toBeNull();
        expect(media.error).toBeNull();
        expect(media.paused).toBe(true);

        play.mockClear();
        await media.play();

        expect(play).toHaveBeenCalledOnce();
        expect(seek).not.toHaveBeenCalled();
      });

      it('keeps the outage on CMAF on pause() before the catalog, and the next attempt comes back paused', async () => {
        const emit = stubPlaya();
        const { media, play } = await playLive(emit);

        stubPlayerPause(emit);
        await failCurrentPlayer(emit);

        const events = recordEvents(media, ATTEMPT_EVENTS);

        await vi.advanceTimersByTimeAsync(1_000);

        expect(play).toHaveBeenCalledOnce();

        media.pause();
        loadAttempt(emit, { firstFrame: false });
        await vi.advanceTimersByTimeAsync(10_000);
        await failCurrentPlayer(emit, PlayerErrorCode.CMAF_INIT_TIMEOUT);
        await vi.advanceTimersByTimeAsync(2_000);
        vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('loading');
        loadAttempt(emit, { firstFrame: false });
        await vi.advanceTimersByTimeAsync(15_000);

        expect(events).toEqual(['loadstart', 'pause', 'loadstart']);
        expect(play).toHaveBeenCalledOnce();
        expect(playerOptions).toHaveLength(3);
        expect(media.engine).not.toBeNull();
        expect(media.error).toBeNull();
        expect(media.paused).toBe(true);
      });

      it('fires play and waiting on play() during an outage, and resolves once the new Player plays', async () => {
        const emit = stubPlaya();
        const { media, play } = await failWhilePaused(emit);
        const events = recordEvents(media, ATTEMPT_EVENTS);
        const playing = media.play();
        let resolved = false;

        playing.then(() => (resolved = true));
        await vi.advanceTimersByTimeAsync(1_000);

        expect(events).toEqual(['play', 'waiting', 'loadstart']);
        expect(play).toHaveBeenCalledOnce();
        expect(resolved).toBe(false);

        loadAttempt(emit);
        await vi.advanceTimersByTimeAsync(0);

        expect(events).toEqual(['play', 'waiting', 'loadstart', 'playing']);
        expect(resolved).toBe(true);
      });

      it('plays a new Player that has loaded on play() during its attempt', async () => {
        const emit = stubPlaya();
        const { media, play } = await failWhilePaused(emit);

        await vi.advanceTimersByTimeAsync(1_000);
        media.play().catch(noop);

        expect(play).toHaveBeenCalledOnce();
      });

      it('keeps a play() pending through a failed attempt, and at the give-up until pause()', async () => {
        const emit = stubPlaya();
        const { media } = await playLive(emit, { attempts: 2 });

        deferLoads();
        await failCurrentPlayer(emit);

        const playing = media.play();
        let settled = false;

        playing.then(
          () => (settled = true),
          () => (settled = true)
        );
        await vi.advanceTimersByTimeAsync(1_000 + 15_000 + 2_000 + 15_000);

        expect(media.error).not.toBeNull();
        expect(settled).toBe(false);

        media.pause();

        await expect(playing).rejects.toThrow(expect.objectContaining({ name: 'AbortError' }));
      });
    });

    describe('cancellation', () => {
      it.each([
        { name: 'a new source', end: (media: OpenMoqAdapter) => (media.source = { ...SOURCE, url: OTHER_URL }) },
        { name: 'load()', end: (media: OpenMoqAdapter) => media.load() },
        { name: 'detach()', end: (media: OpenMoqAdapter) => media.detach() },
      ])('ends the outage on $name during a wait or an attempt', async ({ end }) => {
        const emit = stubPlaya();
        const { media } = await playLive(emit);
        const loads = deferLoads();
        const destroy = vi.spyOn(Player.prototype, 'destroy');
        const onError = vi.fn();

        media.addEventListener('error', onError);
        await failCurrentPlayer(emit);
        await vi.advanceTimersByTimeAsync(1_000);

        const attempt = media.engine;

        end(media);
        loads[0]!.reject(new Error('Player destroyed'));
        await vi.advanceTimersByTimeAsync(0);

        expect(destroy.mock.contexts).toContain(attempt);

        const players = playerOptions.length;

        await vi.advanceTimersByTimeAsync(120_000);

        expect(playerOptions).toHaveLength(players);
        expect(onError).not.toHaveBeenCalled();
      });

      it('rejects a play() pending during an outage with AbortError on a new source', async () => {
        const emit = stubPlaya();
        const { media } = await playLive(emit);

        await failCurrentPlayer(emit);

        const playing = media.play();

        media.source = { ...SOURCE, url: OTHER_URL };

        await expect(playing).rejects.toThrow(expect.objectContaining({ name: 'AbortError' }));
      });
    });

    it("mirrors the new Player's levels into the tracks after an outage", async () => {
      const emit = stubPlaya();
      const { media } = await playLive(emit);

      emit('levelsloaded', { levels: [level(0, 'video-720p'), level(1, 'video-360p')] });

      expect(media.videoRenditions.length).toBe(2);

      await failCurrentPlayer(emit);

      expect(media.videoRenditions.length).toBe(0);

      await vi.advanceTimersByTimeAsync(1_000);
      loadAttempt(emit);
      emit('levelsloaded', { levels: [level(0, 'video-720p')] });

      expect(media.videoRenditions.length).toBe(1);
    });

    it('warns when an outage starts, on each attempt and at the give-up', async () => {
      const emit = stubPlaya();
      const { media } = await playLive(emit, { attempts: 1 });
      const warn = vi.mocked(console.warn);

      warn.mockClear();
      deferLoads();
      await failCurrentPlayer(emit);
      await vi.advanceTimersByTimeAsync(1_000 + 15_000);

      expect(media.error).not.toBeNull();
      expect(warn.mock.calls.map(([message]) => message)).toEqual([
        expect.stringContaining('0x1003: Session closed'),
        expect.stringContaining('Reconnecting (attempt 1/1 in 1000 ms)'),
        expect.stringContaining('Gave up reconnecting after 1 attempts'),
      ]);
    });
  });

  describe('live state', () => {
    it('is unknown with every live value NaN before metadata', async () => {
      stubPlaya();

      const media = setup();

      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      expect(liveValues(media)).toEqual(UNKNOWN_LIVE_VALUES);
    });

    it('turns live on metadata, with a live edge at the playback position', async () => {
      const emit = stubPlaya();
      const media = setup();
      const events = recordEvents(media, LIVE_EVENTS);

      vi.spyOn(Player.prototype, 'currentTime', 'get').mockReturnValue(12_500);
      await loadMetadata(media, emit);

      expect(events).toEqual(['loadedmetadata', 'durationchange', 'streamtypechange', 'targetlivewindowchange']);
      expect(liveValues(media)).toEqual({
        streamType: 'live',
        duration: Number.POSITIVE_INFINITY,
        targetLiveWindow: 0,
        liveEdgeStart: 12.5,
      });
    });

    it.each([
      { from: 'playing', event: 'play', events: ['timeupdate', 'pause', 'ended'] },
      { from: 'paused', event: 'pause', events: ['timeupdate', 'ended'] },
    ] as const)('has no live edge once Playa ends while $from', async ({ from, event, events: expected }) => {
      const emit = stubPlaya();
      const media = setup();

      await loadMetadata(media, emit);
      emit('statechange', { state: from });
      emit(event, {});

      const events = recordEvents(media, ['timeupdate', 'pause', 'ended']);

      emit('statechange', { state: 'ended' });
      emit('ended', {});

      expect(events).toEqual(expected);
      expect(media.paused).toBe(true);
      expect(liveValues(media)).toEqual({
        streamType: 'live',
        duration: Number.POSITIVE_INFINITY,
        targetLiveWindow: 0,
        liveEdgeStart: Number.NaN,
      });
    });

    it('fires no change when Playa is ready again', async () => {
      const emit = stubPlaya();
      const media = setup();

      await loadMetadata(media, emit);

      const events = recordEvents(media, LIVE_EVENTS);

      emit('ready', { isLive: true, levels: [], audioTracks: [] });

      expect(events).toEqual([]);
    });

    it('resets before emptied when the source is cleared', async () => {
      const emit = stubPlaya();
      const media = setup();

      await loadMetadata(media, emit);

      const events = recordEvents(media, LIVE_EVENTS);

      media.source = null;

      expect(events).toEqual(['streamtypechange', 'targetlivewindowchange', 'emptied']);
      expect(liveValues(media)).toEqual(UNKNOWN_LIVE_VALUES);
    });

    it('resets on detach', async () => {
      const emit = stubPlaya();
      const media = setup();

      await loadMetadata(media, emit);

      const events = recordEvents(media, LIVE_EVENTS);

      media.detach();

      expect(events).toEqual(['streamtypechange', 'targetlivewindowchange']);
      expect(liveValues(media)).toEqual(UNKNOWN_LIVE_VALUES);
    });
  });

  describe('targetLiveWindow', () => {
    it('is Infinity on live once Playa has a media timeline to seek in', async () => {
      const emit = stubPlaya();
      const media = setup();

      stubTimeline();
      await loadMetadata(media, emit);

      expect(media.targetLiveWindow).toBe(Number.POSITIVE_INFINITY);
    });

    it.each([
      { missing: 'a covering timeline', stub: () => stubTimeline().seekable.mockReturnValue(false) },
      { missing: 'a timeline start', stub: () => stubTimeline().seekableStart.mockReturnValue(undefined) },
      { missing: 'a duration', stub: () => stubTimeline().duration.mockReturnValue(undefined) },
    ])('stays 0 without $missing', async ({ stub }) => {
      const emit = stubPlaya();
      const media = setup();

      stub();
      await loadMetadata(media, emit);

      expect(media.targetLiveWindow).toBe(0);
    });

    it("changes as Playa's window opens and is lost on a later tick, with the edge left at Playa's last timeline entry", async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

      const emit = stubPlaya();
      const media = setup();
      const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);

      await startPlaying(media, emit);

      const events = recordEvents(media, ['targetlivewindowchange']);
      const { seekable } = stubTimeline();

      emit('durationchange', { duration: 12_500 });

      expect(media.targetLiveWindow).toBe(Number.POSITIVE_INFINITY);

      seekable.mockReturnValue(false);
      now.mockReturnValue(4_000);
      vi.advanceTimersByTime(1_000);

      expect(media.targetLiveWindow).toBe(0);
      expect(timeRanges(media.seekable)).toEqual([[12.5, 12.5]]);
      expect(media.liveEdgeStart).toBe(12.5);
      expect(events).toEqual(['targetlivewindowchange', 'targetlivewindowchange']);
    });
    it('stays Infinity, with an empty window at the newest entry, when the start passes a timeline that stops arriving', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });

      const emit = stubPlaya();
      const media = setup();
      const { seekableStart } = stubTimeline();

      await playThenPause(media, emit);

      const events = recordEvents(media, ['targetlivewindowchange']);

      seekableStart.mockReturnValue(undefined);
      vi.advanceTimersByTime(30_000);

      expect(media.targetLiveWindow).toBe(Number.POSITIVE_INFINITY);
      expect(timeRanges(media.seekable)).toEqual([[12.5, 12.5]]);
      expect(media.liveEdgeStart).toBe(12.5);
      expect(events).toEqual([]);

      seekableStart.mockReturnValue(4_500);
      vi.advanceTimersByTime(1_000);

      expect(timeRanges(media.seekable)).toEqual([[4.5, 12.5]]);
    });
  });

  describe('streamType', () => {
    it('is on-demand for an on-demand catalog track, with its duration and no live window', async () => {
      const emit = stubPlaya();
      const media = setup();
      const events = recordEvents(media, LIVE_EVENTS);

      stubCatalog([ON_DEMAND_TRACK]);
      await loadMetadata(media, emit);

      expect(events).toEqual(['loadedmetadata', 'durationchange', 'streamtypechange']);
      expect(liveValues(media)).toEqual({
        streamType: 'on-demand',
        duration: 30,
        targetLiveWindow: Number.NaN,
        liveEdgeStart: Number.NaN,
      });
    });

    it('has no duration for an on-demand track without one', async () => {
      const emit = stubPlaya();
      const media = setup();

      stubCatalog([{ name: 'video-720p', packaging: 'cmaf', isLive: false }]);
      await loadMetadata(media, emit);

      expect(media.streamType).toBe('on-demand');
      expect(media.duration).toBeNaN();
    });

    it('takes the on-demand duration from the catalog track of the current level', async () => {
      const emit = stubPlaya();
      const media = setup();

      stubCatalog([{ name: 'video-1080p', packaging: 'cmaf', isLive: false }, ON_DEMAND_TRACK]);
      vi.spyOn(Player.prototype, 'levels', 'get').mockReturnValue([level(0, 'video-1080p'), level(1, 'video-720p')]);
      vi.spyOn(Player.prototype, 'currentLevel', 'get').mockReturnValue(1);
      await loadMetadata(media, emit);

      expect(media.streamType).toBe('on-demand');
      expect(media.duration).toBe(30);
    });

    it('takes liveness from Playa, not from the catalog video track', async () => {
      const emit = stubPlaya();
      const media = setup();

      stubCatalog([{ name: 'video-720p', packaging: 'cmaf', isLive: true }]);
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');
      emit('statechange', { state: 'loading' });
      emit('ready', { isLive: false, levels: [], audioTracks: [] });

      expect(media.streamType).toBe('on-demand');
    });

    it('is on-demand for a recorded audio-only stream', async () => {
      const emit = stubPlaya();
      const media = setup();

      stubCatalog([]);
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');
      emit('statechange', { state: 'loading' });
      emit('ready', { isLive: false, levels: [], audioTracks: [] });

      expect(media.streamType).toBe('on-demand');
      expect(media.duration).toBeNaN();
    });

    it("turns on-demand on livechange, with the catalog's duration, its window kept, and stops the progress tick", async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

      const emit = stubPlaya();
      const media = setup();

      stubCatalog([{ name: 'video-720p', packaging: 'cmaf', isLive: true }]);
      stubTimeline();
      await startPlaying(media, emit);
      stubCatalog([{ ...ON_DEMAND_TRACK, name: 'video-720p' }]);

      const events = recordEvents(media, [...LIVE_EVENTS, 'progress']);

      emit('livechange', { isLive: false });

      expect(events).toEqual(['durationchange', 'streamtypechange', 'targetlivewindowchange', 'progress']);
      expect(liveValues(media)).toEqual({
        streamType: 'on-demand',
        duration: 30,
        targetLiveWindow: Number.NaN,
        liveEdgeStart: Number.NaN,
      });
      expect(timeRanges(media.seekable)).toEqual([[2.5, 12.5]]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('opens no window on a livechange to on-demand when none was open while live', async () => {
      const emit = stubPlaya();
      const media = setup();
      const { seekableStart } = stubTimeline();

      seekableStart.mockReturnValue(undefined);
      stubCatalog([{ name: 'video-720p', packaging: 'cmaf', isLive: true }]);
      await startPlaying(media, emit);
      seekableStart.mockReturnValue(2_500);
      stubCatalog([{ ...ON_DEMAND_TRACK, name: 'video-720p' }]);
      emit('livechange', { isLive: false });

      expect(media.seekable.length).toBe(0);
    });

    it('moves the end of a window kept after a livechange to on-demand with durationchange', async () => {
      const emit = stubPlaya();
      const media = setup();
      const { duration } = stubTimeline();

      stubCatalog([{ name: 'video-720p', packaging: 'cmaf', isLive: true }]);
      await startPlaying(media, emit);
      stubCatalog([{ ...ON_DEMAND_TRACK, name: 'video-720p' }]);
      emit('livechange', { isLive: false });
      duration.mockReturnValue(20_000);
      emit('durationchange', { duration: 20_000 });

      expect(timeRanges(media.seekable)).toEqual([[2.5, 20]]);
    });

    it('turns live on livechange, with a fresh live edge, seekable at the edge and progress every second', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });

      const emit = stubPlaya();
      const media = setup();

      const currentLevel = vi.spyOn(Player.prototype, 'currentLevel', 'get').mockReturnValue(0);

      stubCatalog([ON_DEMAND_TRACK, { name: 'video-1080p', packaging: 'cmaf', isLive: true }]);
      vi.spyOn(Player.prototype, 'levels', 'get').mockReturnValue([level(0, 'video-720p'), level(1, 'video-1080p')]);

      const { currentTime } = await startPlaying(media, emit);

      vi.advanceTimersByTime(60_000);
      currentTime.mockReturnValue(70_000);
      currentLevel.mockReturnValue(1);

      const events = recordEvents(media, [...LIVE_EVENTS, 'progress']);

      emit('livechange', { isLive: true });

      expect(events).toEqual(['durationchange', 'streamtypechange', 'targetlivewindowchange', 'progress']);
      expect(liveValues(media)).toEqual({
        streamType: 'live',
        duration: Number.POSITIVE_INFINITY,
        targetLiveWindow: 0,
        liveEdgeStart: 70,
      });
      expect(timeRanges(media.seekable)).toEqual([[70, 70]]);

      vi.advanceTimersByTime(3_000);

      expect(events.slice(4)).toEqual(['progress', 'progress', 'progress']);

      emit('pause', {});
      emit('play', {});
      vi.advanceTimersByTime(2_000);

      expect(media.liveEdgeStart).toBe(75);
    });

    it('keeps the live edge moving through a pause after a livechange to live during playback', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });

      const emit = stubPlaya();
      const media = setup();

      stubCatalog([ON_DEMAND_TRACK]);

      const { state, currentTime } = await startPlaying(media, emit);

      vi.advanceTimersByTime(60_000);
      currentTime.mockReturnValue(70_000);
      stubCatalog([{ name: 'video-720p', packaging: 'cmaf', isLive: true }]);
      emit('livechange', { isLive: true });
      state.mockReturnValue('paused');
      emit('statechange', { state: 'paused' });
      emit('pause', {});
      vi.advanceTimersByTime(60_000);

      expect(media.liveEdgeStart).toBe(130);
    });

    it('starts no progress tick on a livechange to live before play', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

      const emit = stubPlaya();
      const media = setup();

      stubCatalog([ON_DEMAND_TRACK]);
      await loadMetadata(media, emit);
      stubCatalog([{ name: 'video-720p', packaging: 'cmaf', isLive: true }]);
      emit('livechange', { isLive: true });

      expect(media.streamType).toBe('live');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('fires nothing for a livechange of a replaced Player', async () => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);
      media.load();

      const events = recordEvents(media, [...LIVE_EVENTS, 'progress']);

      emit('livechange', { isLive: false });

      expect(events).toEqual([]);
    });

    it('resets from on-demand without a live window change when the source is cleared', async () => {
      const emit = stubPlaya();
      const media = setup();

      stubCatalog([ON_DEMAND_TRACK]);
      await loadMetadata(media, emit);

      const events = recordEvents(media, LIVE_EVENTS);

      media.source = null;

      expect(events).toEqual(['streamtypechange', 'emptied']);
      expect(liveValues(media)).toEqual(UNKNOWN_LIVE_VALUES);
    });
  });

  describe('liveEdgeStart', () => {
    it('runs on wall time from the first playing on CMAF, ahead of a stopped playhead', async () => {
      const emit = stubPlaya();
      const media = setup();
      const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
      const currentTime = vi.spyOn(Player.prototype, 'currentTime', 'get').mockReturnValue(12_500);

      vi.spyOn(Player.prototype, 'activeMediaType', 'get').mockReturnValue('video');
      vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('playing');
      await loadMetadata(media, emit);
      emit('play', {});
      emit('playing', {});
      now.mockReturnValue(4_000);

      expect(media.liveEdgeStart).toBe(15.5);

      currentTime.mockReturnValue(13_000);
      emit('pause', {});
      emit('play', {});

      expect(media.liveEdgeStart).toBe(15.5);
    });

    it('restarts from the playback position on every playing on LOC', async () => {
      const emit = stubPlaya();
      const media = setup();
      const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);

      vi.spyOn(Player.prototype, 'currentTime', 'get').mockReturnValue(12_500);
      vi.spyOn(Player.prototype, 'activeMediaType', 'get').mockReturnValue('canvas');
      vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('playing');
      await loadMetadata(media, emit);
      emit('play', {});
      emit('playing', {});
      now.mockReturnValue(4_000);
      emit('pause', {});
      emit('play', {});
      now.mockReturnValue(5_000);

      expect(media.liveEdgeStart).toBe(13.5);
    });

    it('restarts from the new playback position when a LOC stall recovers', async () => {
      const emit = stubPlaya();
      const media = setup();
      const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
      const videoPresentation = vi
        .spyOn(Player.prototype, 'videoPresentation', 'get')
        .mockReturnValue(presentation(1_000_000));
      const { currentTime } = await startPlaying(media, emit, 'canvas');

      emit('stall', STALL);
      currentTime.mockReturnValue(14_000);
      now.mockReturnValue(5_000);
      videoPresentation.mockReturnValue(presentation(2_500_000));
      emit('timeupdate', { currentTime: 14_000 });
      now.mockReturnValue(6_000);

      expect(media.liveEdgeStart).toBe(15);
    });

    it('follows the playback position again for a new source until it plays', async () => {
      const emit = stubPlaya();
      const media = setup();
      const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);

      vi.spyOn(Player.prototype, 'currentTime', 'get').mockReturnValue(12_500);
      vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('playing');
      await loadMetadata(media, emit);
      emit('play', {});
      emit('playing', {});
      now.mockReturnValue(4_000);
      media.load();
      await nextEvent(media, 'loadstart');
      emit('statechange', { state: 'loading' });
      emit('ready', { isLive: true, levels: [], audioTracks: [] });

      expect(media.liveEdgeStart).toBe(12.5);
    });

    it("is Playa's newest timeline entry with a media timeline, not the wall-time estimate", async () => {
      const emit = stubPlaya();
      const media = setup();
      const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
      const { duration } = stubTimeline();

      await startPlaying(media, emit);
      now.mockReturnValue(4_000);

      expect(media.liveEdgeStart).toBe(12.5);

      duration.mockReturnValue(13_500);

      expect(media.liveEdgeStart).toBe(13.5);
    });

    it("follows Playa's newest timeline entry while paused, with the end of seekable", async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });

      const emit = stubPlaya();
      const media = setup();
      const { duration } = stubTimeline();

      await playThenPause(media, emit);
      duration.mockReturnValue(72_500);
      vi.advanceTimersByTime(1_000);

      expect(media.liveEdgeStart).toBe(72.5);
      expect(timeRanges(media.seekable)).toEqual([[2.5, 72.5]]);
    });

    it.each([
      { path: 'LOC', mediaType: 'canvas' as const },
      { path: 'CMAF', mediaType: 'video' as const },
    ])(
      "stays at Playa's newest timeline entry when $path currentTime jumps onto the media timeline",
      async ({ mediaType }) => {
        const emit = stubPlaya();
        const media = setup();
        const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
        const currentTime = vi.spyOn(Player.prototype, 'currentTime', 'get').mockReturnValue(0);

        stubTimeline();
        vi.spyOn(Player.prototype, 'activeMediaType', 'get').mockReturnValue(mediaType);
        vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('playing');
        await loadMetadata(media, emit);
        emit('statechange', { state: 'playing' });
        emit('play', {});
        emit('playing', {});
        now.mockReturnValue(2_000);
        currentTime.mockReturnValue(12_500);

        expect(media.liveEdgeStart).toBe(12.5);
        expect(media.currentTime).toBeGreaterThanOrEqual(media.liveEdgeStart);

        currentTime.mockReturnValue(11_000);

        expect(media.liveEdgeStart).toBe(12.5);
        expect(media.currentTime).toBeLessThan(media.liveEdgeStart);
      }
    );

    it("is Playa's newest timeline entry without a seek window, when LOC maps its resume at live", async () => {
      const emit = stubPlaya();
      const media = setup();
      const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
      const { seekable, seekableStart, duration } = stubTimeline();

      seekable.mockReturnValue(false);
      seekableStart.mockReturnValue(undefined);

      const { currentTime } = await startPlaying(media, emit, 'canvas');

      now.mockReturnValue(4_000);
      emit('pause', {});
      duration.mockReturnValue(22_500);
      emit('durationchange', { duration: 22_500 });
      now.mockReturnValue(14_000);
      emit('play', {});
      now.mockReturnValue(14_400);
      currentTime.mockReturnValue(22_500);

      expect(media.targetLiveWindow).toBe(0);
      expect(media.liveEdgeStart).toBe(22.5);
      expect(timeRanges(media.seekable)).toEqual([[22.5, 22.5]]);
    });
  });

  describe('duration', () => {
    it('stays Infinity when Playa reports a duration', async () => {
      const emit = stubPlaya();
      const media = setup();

      await loadMetadata(media, emit);

      const events = recordEvents(media, LIVE_EVENTS);

      vi.spyOn(Player.prototype, 'duration', 'get').mockReturnValue(5_000);
      emit('durationchange', { duration: 5_000 });

      expect(media.duration).toBe(Number.POSITIVE_INFINITY);
      expect(events).toEqual([]);
    });
  });

  describe('seekable', () => {
    it('is empty before metadata and on demand', async () => {
      const emit = stubPlaya();
      const media = setup();

      stubCatalog([ON_DEMAND_TRACK]);
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      expect(media.seekable.length).toBe(0);

      emit('statechange', { state: 'loading' });
      emit('ready', { isLive: false, levels: [], audioTracks: [] });

      expect(media.streamType).toBe('on-demand');
      expect(media.seekable.length).toBe(0);
    });

    it('is the live edge alone, moved only by progress', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });

      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);

      expect(timeRanges(media.seekable)).toEqual([[12.5, 12.5]]);

      vi.advanceTimersByTime(1_500);

      expect(timeRanges(media.seekable)).toEqual([[13.5, 13.5]]);
      expect(media.liveEdgeStart).toBe(14);
    });

    it("spans Playa's media timeline from its oldest entry to its newest", async () => {
      const emit = stubPlaya();
      const media = setup();

      stubTimeline();
      await startPlaying(media, emit);

      expect(timeRanges(media.seekable)).toEqual([[2.5, 12.5]]);
    });

    it("moves its end with Playa's newest entry, with a progress", async () => {
      const emit = stubPlaya();
      const media = setup();
      const { duration } = stubTimeline();

      await startPlaying(media, emit);

      const events = recordEvents(media, ['progress']);

      duration.mockReturnValue(13_500);

      expect(timeRanges(media.seekable)).toEqual([[2.5, 12.5]]);

      emit('durationchange', { duration: 13_500 });

      expect(timeRanges(media.seekable)).toEqual([[2.5, 13.5]]);
      expect(events).toEqual(['progress']);
    });

    it.each(['ended', 'source cleared', 'detached'] as const)('is empty once %s, with a progress', async (reset) => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);

      const events = recordEvents(media, ['progress']);

      if (reset === 'ended') emit('statechange', { state: 'ended' });
      else if (reset === 'source cleared') media.source = null;
      else media.detach();

      expect(media.seekable.length).toBe(0);
      expect(events).toEqual(['progress']);
    });
  });

  describe('buffered', () => {
    it("is the video's buffer on CMAF, moved onto Playa's time", async () => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);

      const video = media.target!;

      vi.spyOn(video, 'currentTime', 'get').mockReturnValue(2.5);
      vi.spyOn(video, 'buffered', 'get').mockReturnValue(createTimeRange(1, 4));

      expect(timeRanges(media.buffered)).toEqual([[11, 14]]);
    });

    it('is empty on LOC', async () => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit, 'canvas');

      expect(media.buffered.length).toBe(0);
    });
  });

  describe('currentTime', () => {
    it('jumps to live for a seek to the end of seekable, with the seeked of the jump', async () => {
      const emit = stubPlaya();
      const media = setup();
      const jump = stubJump(emit);

      await startPlaying(media, emit);

      const events = recordEvents(media, ['seeking', 'seeked']);

      media.currentTime = media.seekable.end(0);
      await nextEvent(media, 'seeked');

      expect(jump).toHaveBeenCalledOnce();
      expect(events).toEqual(['seeking', 'seeked']);
    });

    it('is seeking from the jump until the video lands', async () => {
      const emit = stubPlaya();
      const media = setup();

      stubJump(emit, { lands: false });
      await startPlaying(media, emit);
      media.currentTime = media.seekable.end(0);

      expect(media.seeking).toBe(true);

      emit('seeked', { currentTime: 20_000 });
      await nextEvent(media, 'seeked');

      expect(media.seeking).toBe(false);
    });

    it('jumps for a seek past the end, as for one to it', async () => {
      const emit = stubPlaya();
      const media = setup();
      const jump = stubJump(emit);

      await startPlaying(media, emit);
      media.currentTime = media.seekable.end(0) + 10;

      expect(jump).toHaveBeenCalledOnce();
    });

    it('settles in place for a seek short of the end', async () => {
      const emit = stubPlaya();
      const media = setup();
      const jump = stubJump(emit);
      const seek = vi.spyOn(Player.prototype, 'seek').mockResolvedValue();

      await startPlaying(media, emit);

      const events = recordEvents(media, ['seeking', 'seeked']);

      media.currentTime = media.seekable.end(0) - 0.5;
      await nextEvent(media, 'seeked');

      expect(jump).not.toHaveBeenCalled();
      expect(seek).not.toHaveBeenCalled();
      expect(events).toEqual(['seeking', 'seeked']);
      expect(media.currentTime).toBe(12.5);
    });

    it('settles in place when Playa has nothing newer to jump to', async () => {
      const emit = stubPlaya();
      const media = setup();

      stubJump(emit, { jumps: false });
      await startPlaying(media, emit);

      const events = recordEvents(media, ['seeking', 'seeked']);

      media.currentTime = media.seekable.end(0);
      await nextEvent(media, 'seeked');

      expect(events).toEqual(['seeking', 'seeked']);
    });

    it('restarts the live edge from a LOC jump, whose playback position does not move', async () => {
      const emit = stubPlaya();
      const media = setup();
      const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);

      stubJump(emit);
      await startPlaying(media, emit, 'canvas');
      now.mockReturnValue(9_000);
      media.currentTime = media.seekable.end(0);
      await nextEvent(media, 'seeked');

      expect(media.liveEdgeStart).toBe(12.5);
    });

    it('keeps the live edge on a CMAF jump', async () => {
      const emit = stubPlaya();
      const media = setup();
      const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);

      stubJump(emit);
      await startPlaying(media, emit);
      now.mockReturnValue(9_000);
      media.currentTime = media.seekable.end(0);
      await nextEvent(media, 'seeked');

      expect(media.liveEdgeStart).toBe(20.5);
    });

    it('settles in place for a seek to live while paused, without starting playback', async () => {
      const emit = stubPlaya();
      const media = setup();
      const play = vi.spyOn(Player.prototype, 'play');

      stubJump(emit);
      await playThenPause(media, emit);

      const events = recordEvents(media, ['seeking', 'seeked']);

      media.currentTime = media.seekable.end(0);
      await nextEvent(media, 'seeked');

      expect(events).toEqual(['seeking', 'seeked']);
      expect(play).not.toHaveBeenCalled();
      expect(media.paused).toBe(true);
    });

    it.each([false, true])(
      'settles in place for a seek or a seek to live after a fatal error, keeping paused %s',
      async (paused) => {
        const emit = stubPlaya();
        const media = setup();
        const seek = stubSeek(emit);

        stubTimeline();
        stubJump(emit);
        await startPlaying(media, emit);
        media.currentTime = 5;
        emit('seeked', { currentTime: 5_000 });
        await nextEvent(media, 'seeked');
        failPlaya(emit);
        seek.mockRejectedValue(new Error('Cannot seek in state error; expected playing or paused'));

        if (paused) media.pause();

        const events = recordEvents(media, ['seeking', 'seeked', 'play', 'pause']);

        media.currentTime = 8;
        await nextEvent(media, 'seeked');
        media.currentTime = media.seekable.end(0);
        await nextEvent(media, 'seeked');

        expect(events).toEqual(['seeking', 'seeked', 'seeking', 'seeked']);
        expect(media.paused).toBe(paused);
        expect(media.seeking).toBe(false);
      }
    );

    it('seeks Playa to the target in ms within its media timeline', async () => {
      const emit = stubPlaya();
      const media = setup();
      const seek = stubSeek(emit);
      const jump = stubJump(emit);

      stubTimeline();
      await startPlaying(media, emit);
      media.currentTime = 5;

      expect(seek).toHaveBeenCalledExactlyOnceWith(5_000);
      expect(jump).not.toHaveBeenCalled();
      expect(media.seeking).toBe(true);

      emit('seeked', { currentTime: 5_000 });
      await nextEvent(media, 'seeked');

      expect(media.seeking).toBe(false);
    });

    it.each(['video', 'canvas'] as const)(
      'seeks in the window kept after a livechange to on-demand on %s',
      async (mediaType) => {
        const emit = stubPlaya();
        const media = setup();
        const seek = stubSeek(emit);

        stubCatalog([{ name: 'video-720p', packaging: 'cmaf', isLive: true }]);
        stubTimeline();
        await startPlaying(media, emit, mediaType);
        stubCatalog([{ ...ON_DEMAND_TRACK, name: 'video-720p' }]);
        emit('livechange', { isLive: false });
        media.currentTime = 5;

        expect(seek).toHaveBeenCalledExactlyOnceWith(5_000);
      }
    );

    it('seeks to the start of the media timeline for a target before it', async () => {
      const emit = stubPlaya();
      const media = setup();
      const seek = stubSeek(emit);

      stubTimeline();
      await startPlaying(media, emit);
      media.currentTime = 0;

      expect(seek).toHaveBeenCalledExactlyOnceWith(2_500);
    });

    it('jumps to live for a seek to the end of a media timeline', async () => {
      const emit = stubPlaya();
      const media = setup();
      const seek = stubSeek(emit);
      const jump = stubJump(emit);

      stubTimeline();
      await startPlaying(media, emit);
      media.currentTime = media.seekable.end(0);

      expect(jump).toHaveBeenCalledOnce();
      expect(seek).not.toHaveBeenCalled();
    });

    it("returns to live by seeking to Playa's newest entry once it has seeked, as Playa then refuses to jump", async () => {
      const emit = stubPlaya();
      const media = setup();
      const seek = stubSeek(emit);
      const { duration } = stubTimeline();

      stubJump(emit, { jumps: false });
      await startPlaying(media, emit);
      media.currentTime = 5;
      await flush();
      duration.mockReturnValue(13_000);
      media.currentTime = media.seekable.end(0);

      expect(seek).toHaveBeenLastCalledWith(13_000);
    });

    it("seeks to Playa's current newest entry for a seek to live while paused", async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });

      const emit = stubPlaya();
      const media = setup();
      const seek = stubSeek(emit);
      const { duration } = stubTimeline();

      stubJump(emit, { jumps: false });

      const { state } = await startPlaying(media, emit);

      media.currentTime = 5;
      await vi.advanceTimersByTimeAsync(0);
      state.mockReturnValue('paused');
      emit('statechange', { state: 'paused' });
      emit('pause', {});
      duration.mockReturnValue(42_500);
      vi.advanceTimersByTime(1_000);
      media.currentTime = media.seekable.end(0);

      expect(seek).toHaveBeenLastCalledWith(42_500);
    });

    it('jumps to live for any seek while the media timeline has lost its start', async () => {
      const emit = stubPlaya();
      const media = setup();
      const seek = stubSeek(emit);
      const jump = stubJump(emit);
      const { seekableStart } = stubTimeline();

      await startPlaying(media, emit);
      seekableStart.mockReturnValue(undefined);
      emit('durationchange', { duration: 12_500 });
      media.currentTime = 5;

      expect(jump).toHaveBeenCalledOnce();
      expect(seek).not.toHaveBeenCalled();
    });

    it('settles in place for a seek to the end of a media timeline that Playa refuses before any seek', async () => {
      const emit = stubPlaya();
      const media = setup();
      const seek = stubSeek(emit);

      stubTimeline();
      stubJump(emit, { jumps: false });
      await startPlaying(media, emit);

      const events = recordEvents(media, ['seeking', 'seeked']);

      media.currentTime = media.seekable.end(0);
      await nextEvent(media, 'seeked');

      expect(seek).not.toHaveBeenCalled();
      expect(events).toEqual(['seeking', 'seeked']);
    });

    it('settles in place when Playa refuses a seek within its media timeline, which then does not count as one', async () => {
      const emit = stubPlaya();
      const media = setup();
      const seek = vi.spyOn(Player.prototype, 'seek').mockRejectedValue(new RangeError('Before the first sample'));

      stubTimeline();
      stubJump(emit, { jumps: false });
      await startPlaying(media, emit);

      const events = recordEvents(media, ['seeking', 'seeked']);

      media.currentTime = 5;
      await nextEvent(media, 'seeked');

      expect(events).toEqual(['seeking', 'seeked']);
      expect(media.seeking).toBe(false);

      media.currentTime = media.seekable.end(0);

      expect(seek).toHaveBeenCalledOnce();
    });

    it('ends a seek Playa announced and then refused, with one seeking and one seeked', async () => {
      const emit = stubPlaya();
      const media = setup();

      vi.spyOn(Player.prototype, 'seek').mockImplementation(async (timeMs) => {
        emit('seeking', { targetTime: timeMs });
        throw new RangeError('Before the first sample');
      });
      stubTimeline();
      await startPlaying(media, emit);

      const events = recordEvents(media, ['seeking', 'seeked']);

      media.currentTime = 5;

      expect(media.seeking).toBe(true);

      await nextEvent(media, 'seeked');

      expect(events).toEqual(['seeking', 'seeked']);
      expect(media.seeking).toBe(false);
    });

    it('keeps a pending seek until it lands when Playa refuses a later one without announcing it', async () => {
      const emit = stubPlaya();
      const media = setup();
      const seek = stubSeek(emit);

      stubTimeline();
      await startPlaying(media, emit);

      const events = recordEvents(media, ['seeking', 'seeked']);

      media.currentTime = 5;
      seek.mockRejectedValueOnce(new RangeError('Before the first sample'));
      media.currentTime = 4;
      await flush();

      expect(media.seeking).toBe(true);

      emit('seeked', { currentTime: 5_000 });
      await flush();

      expect(media.seeking).toBe(false);
      expect(events).toEqual(['seeking', 'seeked']);
    });

    it.each([
      { outcome: 'admits', settle: (seek: PublicPromise<void>) => seek.resolve() },
      { outcome: 'refuses', settle: (seek: PublicPromise<void>) => seek.reject(new RangeError('Gone')) },
    ])('ignores a seek the previous source $outcome after a reload', async ({ settle }) => {
      const emit = stubPlaya();
      const media = setup();
      const pending = createPublicPromise<void>();
      const seek = vi.spyOn(Player.prototype, 'seek').mockReturnValue(pending);

      stubTimeline();
      stubJump(emit, { jumps: false });
      await startPlaying(media, emit);
      media.currentTime = 5;
      media.load();
      await nextEvent(media, 'loadstart');
      emit('statechange', { state: 'loading' });
      emit('ready', { isLive: true, levels: [], audioTracks: [] });

      const events = recordEvents(media, ['seeking', 'seeked']);

      settle(pending);
      await flush();

      expect(events).toEqual([]);

      media.currentTime = media.seekable.end(0);
      await nextEvent(media, 'seeked');

      expect(seek).toHaveBeenCalledOnce();
    });

    it('does not count a seek of the previous source when returning to live', async () => {
      const emit = stubPlaya();
      const media = setup();
      const seek = stubSeek(emit);

      stubTimeline();
      stubJump(emit, { jumps: false });
      await startPlaying(media, emit);
      media.currentTime = 5;
      await flush();
      media.load();
      await nextEvent(media, 'loadstart');
      emit('statechange', { state: 'loading' });
      emit('ready', { isLive: true, levels: [], audioTracks: [] });
      media.currentTime = media.seekable.end(0);

      expect(seek).toHaveBeenCalledOnce();
    });
  });

  describe('play', () => {
    beforeEach(() => {
      vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('loading');
    });

    it('rejects a pending play with AbortError when the source changes', async () => {
      deferLoads();

      const media = setup();

      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      const events = recordEvents(media, ['play']);
      const playing = media.play();

      media.source = { ...SOURCE, url: OTHER_URL };

      await expect(playing).rejects.toThrow(expect.objectContaining({ name: 'AbortError' }));
      await expect(playing).rejects.toBeInstanceOf(DOMException);
      expect(media.paused).toBe(true);
      expect(events).toEqual([]);
    });

    it('does not start the new source until play is called again', async () => {
      const loads = deferLoads();
      const play = vi.spyOn(Player.prototype, 'play').mockImplementation(noop);
      const media = setup();

      media.source = SOURCE;
      await nextEvent(media, 'loadstart');
      media.play().catch(noop);
      media.source = { ...SOURCE, url: OTHER_URL };
      await nextEvent(media, 'loadstart');

      for (const load of loads) load.resolve();

      await flush();

      expect(play).not.toHaveBeenCalled();

      await media.play();

      expect(play).toHaveBeenCalledOnce();
    });

    it.each(['load', 'detach'] as const)('rejects a pending play with AbortError on %s', async (method) => {
      deferLoads();

      const media = setup();

      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      const playing = media.play();

      media[method]();

      await expect(playing).rejects.toThrow(expect.objectContaining({ name: 'AbortError' }));
    });

    it('rejects a play on a loaded source with AbortError when the source changes in the same task', async () => {
      stubPlaya();

      const play = vi.spyOn(Player.prototype, 'play').mockImplementation(noop);
      const media = setup();

      media.source = SOURCE;
      await nextEvent(media, 'loadstart');
      await flush();

      const playing = media.play();

      media.source = { ...SOURCE, url: OTHER_URL };

      await expect(playing).rejects.toThrow(expect.objectContaining({ name: 'AbortError' }));
      expect(play).not.toHaveBeenCalled();
    });

    it('rejects a pending play with NotSupportedError when the load fails, which reports a network error', async () => {
      const loads = deferLoads();
      const media = setup();

      vi.spyOn(console, 'warn').mockImplementation(() => {});
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      const playing = media.play();

      loads[0]!.reject(new Error('Relay unreachable'));

      await expect(playing).rejects.toThrow(expect.objectContaining({ name: 'NotSupportedError' }));
      expect(media.error?.code).toBe(MediaError.MEDIA_ERR_NETWORK);
      expect(media.paused).toBe(true);
    });

    it('plays the reload an error listener starts when the load fails', async () => {
      const loads = deferLoads();
      const play = vi.spyOn(Player.prototype, 'play').mockImplementation(noop);
      const media = setup();
      let playing: Promise<void> | undefined;

      vi.spyOn(console, 'warn').mockImplementation(() => {});
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      media.addEventListener(
        'error',
        () => {
          media.load();
          playing = media.play();
        },
        { once: true }
      );

      loads[0]!.reject(new Error('Relay unreachable'));
      await nextEvent(media, 'loadstart');
      loads[1]!.resolve();

      await expect(playing).resolves.toBeUndefined();
      expect(play).toHaveBeenCalledOnce();
      expect(media.error).toBeNull();
    });

    it('plays the source it was called for once it loads', async () => {
      const loads = deferLoads();
      const play = vi.spyOn(Player.prototype, 'play').mockImplementation(noop);
      const media = setup();

      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      const playing = media.play();

      loads[0]!.resolve();
      await playing;

      expect(play).toHaveBeenCalledOnce();
    });

    it('fires play then playing, without waiting, when it resumes with future data', async () => {
      const emit = stubPlaya();
      const media = setup();

      await playThenPause(media, emit);

      const events = recordEvents(media, ['play', 'waiting', 'playing']);

      vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('playing');
      emit('statechange', { state: 'playing' });
      emit('play', {});

      expect(events).toEqual(['play', 'playing']);
    });

    describe('after a pause', () => {
      /** Playa's `play()`, which reports the change to `playing` at once. */
      function stubPlay(emit: ReturnType<typeof stubPlaya>) {
        return vi.spyOn(Player.prototype, 'play').mockImplementation(() => {
          vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('playing');
          emit('statechange', { state: 'playing' });
          emit('play', {});
        });
      }

      function pauseAgain(emit: ReturnType<typeof stubPlaya>): void {
        vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('paused');
        emit('statechange', { state: 'paused' });
        emit('pause', {});
      }

      function failSeek(emit: ReturnType<typeof stubPlaya>): void {
        emit('error', { severity: 'recoverable', code: PlayerErrorCode.SEEK_FAILED, message: 'Seek failed' });
      }

      it('seeks Playa to where it paused before resuming, with a media timeline', async () => {
        const emit = stubPlaya();
        const media = setup();
        const seek = stubSeek(emit);
        const play = stubPlay(emit);

        stubTimeline({ endMs: 42_500 });
        await playThenPause(media, emit);

        const events = recordEvents(media, ['seeking', 'seeked']);

        await media.play();
        emit('seeked', { currentTime: 12_500 });
        await nextEvent(media, 'seeked');

        expect(seek).toHaveBeenCalledExactlyOnceWith(12_500);
        expect(seek.mock.invocationCallOrder[0]).toBeLessThan(play.mock.invocationCallOrder[0]!);
        expect(events).toEqual(['seeking', 'seeked']);
      });

      it('seeks to where it paused after a livechange to on-demand, with the window kept', async () => {
        const emit = stubPlaya();
        const media = setup();
        const seek = stubSeek(emit);
        const play = stubPlay(emit);

        stubCatalog([{ name: 'video-720p', packaging: 'cmaf', isLive: true }]);
        stubTimeline({ endMs: 42_500 });
        await playThenPause(media, emit);
        stubCatalog([{ ...ON_DEMAND_TRACK, name: 'video-720p' }]);
        emit('livechange', { isLive: false });
        await media.play();

        expect(seek).toHaveBeenCalledExactlyOnceWith(12_500);
        expect(seek.mock.invocationCallOrder[0]).toBeLessThan(play.mock.invocationCallOrder[0]!);
      });

      it('seeks to the start of the media timeline when it has passed where it paused', async () => {
        const emit = stubPlaya();
        const media = setup();
        const seek = stubSeek(emit);

        stubPlay(emit);
        stubTimeline({ startMs: 20_000, endMs: 42_500 });
        await playThenPause(media, emit);
        await media.play();

        expect(seek).toHaveBeenCalledExactlyOnceWith(20_000);
      });

      it('resumes without a seek when there is no media timeline, as Playa resumes at live', async () => {
        const emit = stubPlaya();
        const media = setup();
        const seek = stubSeek(emit);
        const play = stubPlay(emit);

        await playThenPause(media, emit);
        await media.play();

        expect(seek).not.toHaveBeenCalled();
        expect(play).toHaveBeenCalledOnce();
      });

      it('resumes without a seek once it has seeked, as Playa then resumes where it paused', async () => {
        const emit = stubPlaya();
        const media = setup();
        const seek = stubSeek(emit);

        stubPlay(emit);
        stubTimeline();
        await startPlaying(media, emit);
        media.currentTime = 5;
        emit('seeked', { currentTime: 5_000 });
        await nextEvent(media, 'seeked');
        pauseAgain(emit);
        await media.play();

        expect(seek).toHaveBeenCalledExactlyOnceWith(5_000);
      });

      it('keeps a seek to live made while paused after the first resume', async () => {
        const emit = stubPlaya();
        const media = setup();
        const seek = stubSeek(emit);

        stubPlay(emit);
        stubJump(emit, { jumps: false });
        stubTimeline({ endMs: 42_500 });
        await playThenPause(media, emit);
        await media.play();
        emit('seeked', { currentTime: 12_500 });
        await nextEvent(media, 'seeked');
        pauseAgain(emit);
        media.currentTime = media.seekable.end(0);
        emit('seeked', { currentTime: 42_500 });
        await nextEvent(media, 'seeked');
        await media.play();

        expect(seek.mock.calls).toEqual([[12_500], [42_500]]);
      });

      it('seeks to the newest entry when Playa fails to seek to where it paused', async () => {
        const emit = stubPlaya();
        const media = setup();
        const seek = stubSeek(emit);
        const jump = stubJump(emit);

        stubPlay(emit);
        stubTimeline({ endMs: 42_500 });
        await playThenPause(media, emit);

        const events = recordEvents(media, ['seeking', 'seeked']);

        await media.play();
        failSeek(emit);
        await flush();
        emit('seeked', { currentTime: 42_500 });
        await nextEvent(media, 'seeked');

        expect(seek.mock.calls).toEqual([[12_500], [42_500]]);
        expect(jump).not.toHaveBeenCalled();
        expect(events).toEqual(['seeking', 'seeked', 'seeking', 'seeked']);
      });

      it('seeks no further when the seek to the newest entry fails too', async () => {
        const emit = stubPlaya();
        const media = setup();
        const seek = stubSeek(emit);

        stubPlay(emit);
        stubTimeline({ endMs: 42_500 });
        await playThenPause(media, emit);
        await media.play();
        failSeek(emit);
        await flush();
        failSeek(emit);
        await flush();

        expect(seek).toHaveBeenCalledTimes(2);
        expect(media.seeking).toBe(false);
      });

      it('seeks no further when a seek other than the resume fails', async () => {
        const emit = stubPlaya();
        const media = setup();
        const seek = stubSeek(emit);

        stubPlay(emit);
        stubTimeline({ endMs: 42_500 });
        await playThenPause(media, emit);
        await media.play();
        emit('seeked', { currentTime: 12_500 });
        await nextEvent(media, 'seeked');
        media.currentTime = 5;
        failSeek(emit);
        await flush();

        expect(seek.mock.calls).toEqual([[12_500], [5_000]]);
      });

      it('resumes at live without a seek after a seek to live made while paused before any seek', async () => {
        const emit = stubPlaya();
        const media = setup();
        const seek = stubSeek(emit);
        const play = stubPlay(emit);

        stubJump(emit);
        stubTimeline({ endMs: 42_500 });
        await playThenPause(media, emit);
        media.currentTime = media.seekable.end(0);
        await nextEvent(media, 'seeked');
        await media.play();

        expect(seek).not.toHaveBeenCalled();
        expect(play).toHaveBeenCalledOnce();
      });

      it('resumes in place on the next play after the one that went live', async () => {
        const emit = stubPlaya();
        const media = setup();
        const seek = stubSeek(emit);

        stubPlay(emit);
        stubJump(emit);
        stubTimeline({ endMs: 42_500 });
        await playThenPause(media, emit);
        media.currentTime = media.seekable.end(0);
        await nextEvent(media, 'seeked');
        await media.play();
        pauseAgain(emit);
        await media.play();

        expect(seek).toHaveBeenCalledExactlyOnceWith(12_500);
      });

      it('forgets a seek to live made while paused on a later currentTime write', async () => {
        const emit = stubPlaya();
        const media = setup();
        const seek = stubSeek(emit);

        stubPlay(emit);
        stubJump(emit);
        stubTimeline({ endMs: 42_500 });
        await playThenPause(media, emit);
        media.currentTime = media.seekable.end(0);
        await nextEvent(media, 'seeked');
        seek.mockRejectedValueOnce(new Error('Seek admission was superseded'));
        media.currentTime = 5;
        await nextEvent(media, 'seeked');
        await media.play();

        expect(seek.mock.calls).toEqual([[5_000], [12_500]]);
      });

      it('forgets a seek to live made while paused when the source reloads', async () => {
        const emit = stubPlaya();
        const media = setup();
        const seek = stubSeek(emit);

        stubPlay(emit);
        stubJump(emit);
        stubTimeline({ endMs: 42_500 });
        await playThenPause(media, emit);
        media.currentTime = media.seekable.end(0);
        await nextEvent(media, 'seeked');
        media.load();
        await nextEvent(media, 'loadstart');
        emit('statechange', { state: 'loading' });
        emit('ready', { isLive: true, levels: [], audioTracks: [] });
        vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('playing');
        emit('statechange', { state: 'playing' });
        emit('play', {});
        emit('playing', {});
        pauseAgain(emit);
        await media.play();

        expect(seek).toHaveBeenCalledExactlyOnceWith(12_500);
      });
    });
  });

  describe('pause', () => {
    it('fires timeupdate before pause, as a media element does', async () => {
      const emit = stubPlaya();
      const media = setup();

      await loadMetadata(media, emit);
      emit('statechange', { state: 'playing' });
      emit('play', {});

      const events = recordEvents(media, ['timeupdate', 'pause']);

      emit('statechange', { state: 'paused' });
      emit('pause', {});

      expect(events).toEqual(['timeupdate', 'pause']);
    });

    it('fires progress every second on live, so the live edge is read again as it moves away', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });

      const emit = stubPlaya();
      const media = setup();
      const edges: number[] = [];

      await playThenPause(media, emit);
      media.addEventListener('progress', () => edges.push(media.liveEdgeStart));
      vi.advanceTimersByTime(6_000);

      expect(edges).toEqual([13.5, 14.5, 15.5, 16.5, 17.5, 18.5]);
    });

    it('keeps firing progress once live playback resumes, so seekable follows the edge', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

      const emit = stubPlaya();
      const media = setup();

      await playThenPause(media, emit);

      const events = recordEvents(media, ['progress']);

      vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('playing');
      emit('statechange', { state: 'playing' });
      emit('play', {});
      vi.advanceTimersByTime(3_000);

      expect(events).toEqual(['progress', 'progress', 'progress']);
    });

    it('stops firing progress on ended', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

      const emit = stubPlaya();
      const media = setup();

      await playThenPause(media, emit);
      emit('statechange', { state: 'ended' });

      const events = recordEvents(media, ['progress']);

      vi.advanceTimersByTime(3_000);

      expect(events).toEqual([]);
    });

    it('stops firing progress when the source is cleared', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

      const emit = stubPlaya();
      const media = setup();

      await playThenPause(media, emit);
      media.source = null;

      const events = recordEvents(media, ['progress']);

      vi.advanceTimersByTime(3_000);

      expect(events).toEqual([]);
    });

    it('fires no progress on demand', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      stubCatalog([ON_DEMAND_TRACK]);

      const emit = stubPlaya();
      const media = setup();

      await playThenPause(media, emit);

      const events = recordEvents(media, ['progress']);

      vi.advanceTimersByTime(3_000);

      expect(events).toEqual([]);
    });

    it('rejects a pending play with AbortError and does not start the Player', async () => {
      const loads = deferLoads();
      const play = vi.spyOn(Player.prototype, 'play').mockImplementation(noop);
      const media = setup();

      vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('loading');
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      const events = recordEvents(media, ['play']);
      const playing = media.play();

      media.pause();
      loads[0]!.resolve();

      await expect(playing).rejects.toThrow(expect.objectContaining({ name: 'AbortError' }));
      expect(play).not.toHaveBeenCalled();
      expect(media.paused).toBe(true);
      expect(events).toEqual([]);
    });

    it('leaves a Player that is still loading alone', async () => {
      const media = setup();

      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      expect(() => media.pause()).not.toThrow();
      expect(media.engine?.state).toBe('loading');
    });
  });

  describe('paused', () => {
    it.each([
      ['CONNECTION_LOST', PlayerErrorCode.CONNECTION_LOST],
      ['VIDEO_DECODE_ERROR', PlayerErrorCode.VIDEO_DECODE_ERROR],
    ])('stays false through a fatal %s while playing, with no pause', async (_name, code) => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);

      const events = recordEvents(media, ['timeupdate', 'pause']);

      failPlaya(emit, code);

      expect(media.error).not.toBeNull();
      expect(media.paused).toBe(false);
      expect(events).toEqual([]);
    });

    it('stays true through a fatal error while paused', async () => {
      const emit = stubPlaya();
      const media = setup();

      await playThenPause(media, emit);

      const events = recordEvents(media, ['timeupdate', 'pause', 'play']);

      failPlaya(emit);

      expect(media.paused).toBe(true);
      expect(events).toEqual([]);
    });

    it('ignores a stall Playa reports after a fatal error', async () => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);
      failPlaya(emit);

      const events = recordEvents(media, ['timeupdate', 'waiting']);

      emit('stall', STALL);

      expect(media.readyState).toBe(MediaReadyState.HAVE_ENOUGH_DATA);
      expect(events).toEqual([]);
    });

    it('ignores a first frame Playa reports after a fatal error before it', async () => {
      const emit = stubPlaya();
      const media = setup();

      vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('playing');
      await loadMetadata(media, emit);
      emit('statechange', { state: 'playing' });
      emit('play', {});
      failPlaya(emit);

      const events = recordEvents(media, ['loadeddata', ...RECOVERY_EVENTS]);

      emit('playing', {});

      expect(media.readyState).toBe(MediaReadyState.HAVE_METADATA);
      expect(media.paused).toBe(false);
      expect(events).toEqual([]);
    });

    it('does not end a stall that began before a fatal error', async () => {
      const emit = stubPlaya();
      const media = setup();
      const { currentTime } = await startPlaying(media, emit);

      emit('stall', STALL);
      failPlaya(emit);

      const events = recordEvents(media, RECOVERY_EVENTS);

      emit('unstall', STALL);
      emit('playing', {});
      currentTime.mockReturnValue(12_600);
      emit('timeupdate', { currentTime: 12_600 });

      expect(media.readyState).toBe(MediaReadyState.HAVE_CURRENT_DATA);
      expect(events).toEqual([]);
    });

    it.each([
      { name: 'a new source', reload: (media: OpenMoqAdapter) => (media.source = { ...SOURCE, url: OTHER_URL }) },
      { name: 'load()', reload: (media: OpenMoqAdapter) => media.load() },
    ])('turns true without a pause on $name after a fatal error', async ({ reload }) => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);
      failPlaya(emit);

      const events = recordEvents(media, ['pause', 'emptied', 'loadstart']);
      const play = vi.spyOn(Player.prototype, 'play').mockImplementation(noop);

      reload(media);

      expect(media.paused).toBe(true);
      expect(media.error).toBeNull();

      await nextEvent(media, 'loadstart');
      vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('loading');
      await media.play();

      expect(events).toEqual(['emptied', 'loadstart']);
      expect(play).toHaveBeenCalledOnce();
    });

    it('turns true on detach while playing', async () => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);
      media.detach();

      expect(media.paused).toBe(true);
    });

    it('turns true with timeupdate then pause on pause() after a fatal error, without Playa', async () => {
      const emit = stubPlaya();
      const media = setup();
      const pause = vi.spyOn(Player.prototype, 'pause');

      await startPlaying(media, emit);
      failPlaya(emit);

      const events = recordEvents(media, ['timeupdate', 'pause']);

      media.pause();

      expect(media.paused).toBe(true);
      expect(events).toEqual(['timeupdate', 'pause']);

      media.pause();

      expect(events).toEqual(['timeupdate', 'pause']);
      expect(pause).not.toHaveBeenCalled();
    });

    it('fires play then playing on play() after pause() after a fatal error, without Playa or a new Player', async () => {
      const emit = stubPlaya();
      const media = setup();
      const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
      const play = vi.spyOn(Player.prototype, 'play');

      await startPlaying(media, emit, 'canvas');
      failPlaya(emit);
      media.pause();
      now.mockReturnValue(4_000);

      const events = recordEvents(media, ['play', 'waiting', 'playing']);

      await expect(media.play()).resolves.toBeUndefined();

      expect(events).toEqual(['play', 'playing']);
      expect(media.paused).toBe(false);
      expect(playerOptions).toHaveLength(1);
      expect(play).not.toHaveBeenCalled();
      expect(media.liveEdgeStart).toBe(15.5);
    });

    it('fires play then waiting on play() after a stall and a fatal error, pending until pause()', async () => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);
      emit('stall', STALL);
      failPlaya(emit);
      media.pause();

      const events = recordEvents(media, ['play', 'waiting', 'playing']);
      const settled = vi.fn();
      const playing = media.play();

      playing.then(settled, settled);
      await flush();

      expect(events).toEqual(['play', 'waiting']);
      expect(settled).not.toHaveBeenCalled();

      media.pause();

      await expect(playing).rejects.toThrow(expect.objectContaining({ name: 'AbortError' }));
    });

    it.each([
      { name: 'resolves with future data', stall: false, settles: true },
      { name: 'stays pending after a stall', stall: true, settles: false },
    ])('fires nothing on play() after a fatal error while playing, and $name', async ({ stall, settles }) => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);

      if (stall) emit('stall', STALL);

      failPlaya(emit);

      const events = recordEvents(media, ['play', 'waiting', 'playing']);
      const settled = vi.fn();

      media.play().then(settled, settled);
      await flush();

      expect(events).toEqual([]);
      expect(settled).toHaveBeenCalledTimes(settles ? 1 : 0);
    });

    it('rejects play() with NotSupportedError after an unsupported codec, and stays false', async () => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);
      failPlaya(emit, PlayerErrorCode.CODEC_UNSUPPORTED);

      const events = recordEvents(media, ['play', 'waiting', 'playing']);

      await expect(media.play()).rejects.toThrow(expect.objectContaining({ name: 'NotSupportedError' }));
      expect(media.paused).toBe(false);
      expect(events).toEqual([]);
    });
  });

  describe('volume', () => {
    beforeEach(() => {
      FakeAudioContext.instances = [];
      vi.stubGlobal('AudioContext', FakeAudioContext);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('is volume capable before a Player exists', () => {
      const media = new OpenMoqAdapter();

      expect(isMediaVolumeCapable(media)).toBe(true);
      expect(media).toMatchObject({ volume: 1, muted: false });
    });

    it('sets the Player level and relays its volumechange once', async () => {
      const media = setup();
      const onVolumeChange = vi.fn();

      media.source = SOURCE;
      await nextEvent(media, 'loadstart');
      media.addEventListener('volumechange', onVolumeChange);
      media.volume = 0.5;
      media.volume = 0.5;

      expect(media.engine?.volume).toBe(0.5);
      expect(media.volume).toBe(0.5);
      expect(onVolumeChange).toHaveBeenCalledOnce();
    });

    it('throws like a media element for a level outside [0, 1] and keeps the current one', async () => {
      const media = setup();
      const onVolumeChange = vi.fn();

      media.source = SOURCE;
      await nextEvent(media, 'loadstart');
      media.addEventListener('volumechange', onVolumeChange);

      expect(() => {
        media.volume = 1.5;
      }).toThrow(expect.objectContaining({ name: 'IndexSizeError' }));
      expect(() => {
        media.volume = -0.1;
      }).toThrow(expect.objectContaining({ name: 'IndexSizeError' }));
      expect(() => {
        media.volume = Number.NaN;
      }).toThrow(TypeError);
      expect(() => {
        media.volume = Number.POSITIVE_INFINITY;
      }).toThrow(TypeError);
      expect(media.volume).toBe(1);
      expect(media.engine?.volume).toBe(1);
      expect(onVolumeChange).not.toHaveBeenCalled();
    });

    it('announces a level and mute set while no Player exists', () => {
      const media = setup();
      const onVolumeChange = vi.fn();

      media.addEventListener('volumechange', onVolumeChange);
      media.volume = 0.5;
      media.volume = 0.5;
      media.muted = true;
      media.muted = true;

      expect(onVolumeChange).toHaveBeenCalledTimes(2);
    });

    it('passes a level set before the source to the Player', async () => {
      const media = setup();

      media.volume = 0.3;
      media.muted = true;
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');

      expect(media.engine).toMatchObject({ volume: 0.3, muted: true });
    });

    it('keeps the level and mute across a source change', async () => {
      const media = setup();

      media.source = SOURCE;
      await nextEvent(media, 'loadstart');
      media.volume = 0.4;
      media.muted = true;
      media.src = OTHER_URL;
      await nextEvent(media, 'loadstart');

      expect(media.engine).toMatchObject({ volume: 0.4, muted: true });
    });
  });

  describe('muted', () => {
    beforeEach(() => {
      FakeAudioContext.instances = [];
      vi.stubGlobal('AudioContext', FakeAudioContext);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('mutes the Player and relays its volumechange', async () => {
      const media = setup();
      const onVolumeChange = vi.fn();

      media.source = SOURCE;
      await nextEvent(media, 'loadstart');
      media.addEventListener('volumechange', onVolumeChange);
      media.muted = true;
      media.muted = true;

      expect(media.engine?.muted).toBe(true);
      expect(onVolumeChange).toHaveBeenCalledOnce();
    });

    it('resumes LOC audio within the unmuting call and reports the unmute', async () => {
      const media = setup();
      const onVolumeChange = vi.fn();

      media.muted = true;
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');
      media.addEventListener('volumechange', onVolumeChange);
      media.muted = false;

      expect(FakeAudioContext.instances.at(-1)?.resume).toHaveBeenCalledOnce();
      expect(media.muted).toBe(false);
      expect(media.engine?.muted).toBe(false);
      expect(onVolumeChange).toHaveBeenCalledOnce();

      await flush();

      expect(onVolumeChange).toHaveBeenCalledOnce();
    });

    it('keeps the unmute while it is pending, through a level change and a later mute', async () => {
      stubPlaya();

      const media = setup();
      const onVolumeChange = vi.fn();

      vi.stubGlobal('AudioContext', DeferredAudioContext);
      media.muted = true;
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');
      media.addEventListener('volumechange', onVolumeChange);
      media.muted = false;
      media.volume = 0.5;
      await flush();

      expect(media.muted).toBe(false);
      expect(onVolumeChange).toHaveBeenCalledTimes(2);

      const mute = vi.spyOn(media.engine!, 'mute');

      media.muted = true;

      expect(mute).toHaveBeenCalledOnce();
      expect(media.muted).toBe(true);
    });

    it('keeps a mute that follows a pending unmute', async () => {
      stubPlaya();

      const media = setup();

      media.muted = true;
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');
      media.muted = false;
      media.muted = true;
      await flush();

      expect(media.engine?.muted).toBe(true);
      expect(media.muted).toBe(true);
    });

    it('stays unmuted when audio fails to start on unmute', async () => {
      stubPlaya();

      const media = setup();
      const onVolumeChange = vi.fn();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      vi.stubGlobal('AudioContext', RejectingAudioContext);
      media.muted = true;
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');
      media.addEventListener('volumechange', onVolumeChange);
      media.muted = false;
      await flush();

      expect(media.engine?.muted).toBe(false);
      expect(media.muted).toBe(false);
      expect(onVolumeChange).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith('[openmoq-video] Failed to start audio on unmute.', expect.any(DOMException));

      warn.mockRestore();
    });

    it('ignores a failed unmute of a Player replaced since', async () => {
      const media = setup();
      const onVolumeChange = vi.fn();

      vi.stubGlobal('AudioContext', RejectingAudioContext);
      media.muted = true;
      media.source = SOURCE;
      await nextEvent(media, 'loadstart');
      media.muted = false;
      media.addEventListener('volumechange', onVolumeChange);
      media.src = OTHER_URL;
      await nextEvent(media, 'loadstart');

      expect(media.muted).toBe(false);
      expect(media.engine?.muted).toBe(false);
      expect(onVolumeChange).not.toHaveBeenCalled();
    });
  });

  describe('readyState', () => {
    it('drops to HAVE_CURRENT_DATA and fires timeupdate then waiting when Playa stalls while playing', async () => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);

      const events = recordEvents(media, ['timeupdate', 'waiting']);

      emit('stall', STALL);

      expect(media.readyState).toBe(MediaReadyState.HAVE_CURRENT_DATA);
      expect(events).toEqual(['timeupdate', 'waiting']);
    });

    it('fires waiting once for a stall reported again in the same episode', async () => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);

      const waiting = vi.fn();

      media.addEventListener('waiting', waiting);
      emit('stall', STALL);
      emit('stall', STALL);

      expect(waiting).toHaveBeenCalledOnce();
    });

    it.each([
      {
        name: 'while paused',
        readyState: MediaReadyState.HAVE_ENOUGH_DATA,
        reach: async (media: OpenMoqAdapter, emit: ReturnType<typeof stubPlaya>) => playThenPause(media, emit),
      },
      {
        name: 'before the first frame',
        readyState: MediaReadyState.HAVE_METADATA,
        reach: async (media: OpenMoqAdapter, emit: ReturnType<typeof stubPlaya>) => {
          vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('playing');
          await loadMetadata(media, emit);
          emit('statechange', { state: 'playing' });
        },
      },
    ])('ignores a stall $name, and the unstall that ends it', async ({ readyState, reach }) => {
      const emit = stubPlaya();
      const media = setup();

      await reach(media, emit);

      const events = recordEvents(media, ['waiting', ...RECOVERY_EVENTS]);

      emit('stall', STALL);
      emit('unstall', STALL);

      expect(media.readyState).toBe(readyState);
      expect(events).toEqual([]);
    });

    it('stays at HAVE_CURRENT_DATA while currentTime holds on CMAF', async () => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);
      emit('stall', STALL);

      const events = recordEvents(media, RECOVERY_EVENTS);

      emit('timeupdate', { currentTime: 12_500 });

      expect(media.readyState).toBe(MediaReadyState.HAVE_CURRENT_DATA);
      expect(events).toEqual([]);
    });

    it('restores HAVE_ENOUGH_DATA with canplay, playing and canplaythrough once currentTime advances on CMAF', async () => {
      const emit = stubPlaya();
      const media = setup();
      const { currentTime } = await startPlaying(media, emit);

      emit('stall', STALL);

      const events = recordEvents(media, [...RECOVERY_EVENTS, 'timeupdate']);

      currentTime.mockReturnValue(12_600);
      emit('timeupdate', { currentTime: 12_600 });

      expect(media.readyState).toBe(MediaReadyState.HAVE_ENOUGH_DATA);
      expect(events).toEqual([...RECOVERY_EVENTS, 'timeupdate']);
    });

    it('reports HAVE_CURRENT_DATA inside waiting and HAVE_ENOUGH_DATA inside canplay and playing', async () => {
      const emit = stubPlaya();
      const media = setup();
      const { currentTime } = await startPlaying(media, emit);
      const seen: [string, number][] = [];

      for (const type of ['waiting', 'canplay', 'playing']) {
        media.addEventListener(type, () => seen.push([type, media.readyState]));
      }

      emit('stall', STALL);
      currentTime.mockReturnValue(12_600);
      emit('timeupdate', { currentTime: 12_600 });

      expect(seen).toEqual([
        ['waiting', MediaReadyState.HAVE_CURRENT_DATA],
        ['canplay', MediaReadyState.HAVE_ENOUGH_DATA],
        ['playing', MediaReadyState.HAVE_ENOUGH_DATA],
      ]);
    });

    it('holds currentTime through a LOC stall and recovers on the next drawn frame', async () => {
      const emit = stubPlaya();
      const media = setup();
      const videoPresentation = vi
        .spyOn(Player.prototype, 'videoPresentation', 'get')
        .mockReturnValue(presentation(1_000_000));
      const { currentTime } = await startPlaying(media, emit, 'canvas');

      emit('stall', STALL);
      currentTime.mockReturnValue(14_000);
      emit('timeupdate', { currentTime: 14_000 });

      expect(media.currentTime).toBe(12.5);
      expect(media.readyState).toBe(MediaReadyState.HAVE_CURRENT_DATA);

      videoPresentation.mockReturnValue(null);
      emit('timeupdate', { currentTime: 14_000 });

      expect(media.readyState).toBe(MediaReadyState.HAVE_CURRENT_DATA);

      const events = recordEvents(media, RECOVERY_EVENTS);

      videoPresentation.mockReturnValue(presentation(2_500_000));
      emit('timeupdate', { currentTime: 14_000 });

      expect(media.currentTime).toBe(14);
      expect(media.readyState).toBe(MediaReadyState.HAVE_ENOUGH_DATA);
      expect(events).toEqual(RECOVERY_EVENTS);
    });

    it('recovers on unstall before time advances', async () => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);
      emit('stall', STALL);

      const events = recordEvents(media, RECOVERY_EVENTS);

      emit('unstall', STALL);

      expect(media.readyState).toBe(MediaReadyState.HAVE_ENOUGH_DATA);
      expect(events).toEqual(RECOVERY_EVENTS);
    });

    it('ends the stall instead of firing loadeddata again when Playa reports playing during it', async () => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit);
      emit('stall', STALL);

      const events = recordEvents(media, ['loadeddata', ...RECOVERY_EVENTS]);

      emit('playing', {});

      expect(media.readyState).toBe(MediaReadyState.HAVE_ENOUGH_DATA);
      expect(events).toEqual(RECOVERY_EVENTS);
    });

    it('keeps the stall across a pause and recovers after play once time advances', async () => {
      const emit = stubPlaya();
      const media = setup();
      const { state, currentTime } = await startPlaying(media, emit);

      emit('stall', STALL);
      state.mockReturnValue('paused');
      emit('statechange', { state: 'paused' });
      emit('pause', {});

      expect(media.readyState).toBe(MediaReadyState.HAVE_CURRENT_DATA);

      const events = recordEvents(media, ['play', 'waiting', ...RECOVERY_EVENTS]);
      let waitingReadyState: number | undefined;

      media.addEventListener('waiting', () => (waitingReadyState = media.readyState));
      state.mockReturnValue('playing');
      emit('statechange', { state: 'playing' });
      emit('play', {});

      expect(events).toEqual(['play', 'waiting']);
      expect(waitingReadyState).toBe(MediaReadyState.HAVE_CURRENT_DATA);

      currentTime.mockReturnValue(12_600);
      emit('timeupdate', { currentTime: 12_600 });

      expect(events).toEqual(['play', 'waiting', ...RECOVERY_EVENTS]);
    });

    it('keeps a CMAF stall when currentTime has moved by the time play resumes it', async () => {
      const emit = stubPlaya();
      const media = setup();
      const { state, currentTime } = await startPlaying(media, emit);

      emit('stall', STALL);
      state.mockReturnValue('paused');
      emit('statechange', { state: 'paused' });
      emit('pause', {});
      currentTime.mockReturnValue(12_543);
      state.mockReturnValue('playing');
      emit('statechange', { state: 'playing' });
      emit('play', {});

      const events = recordEvents(media, RECOVERY_EVENTS);

      emit('timeupdate', { currentTime: 12_543 });

      expect(media.readyState).toBe(MediaReadyState.HAVE_CURRENT_DATA);
      expect(events).toEqual([]);

      currentTime.mockReturnValue(12_600);
      emit('timeupdate', { currentTime: 12_600 });

      expect(events).toEqual(RECOVERY_EVENTS);
    });

    it('keeps holding LOC currentTime when play resumes a LOC stall', async () => {
      const emit = stubPlaya();
      const media = setup();
      const { state, currentTime } = await startPlaying(media, emit, 'canvas');

      emit('stall', STALL);
      state.mockReturnValue('paused');
      emit('statechange', { state: 'paused' });
      emit('pause', {});
      currentTime.mockReturnValue(14_000);
      state.mockReturnValue('playing');
      emit('statechange', { state: 'playing' });
      emit('play', {});

      expect(media.currentTime).toBe(12.5);
    });

    it('fires play then waiting, and no playing, when play starts before the first frame', async () => {
      const emit = stubPlaya();
      const media = setup();

      vi.spyOn(Player.prototype, 'state', 'get').mockReturnValue('playing');
      await loadMetadata(media, emit);

      const events = recordEvents(media, ['play', 'waiting', 'playing']);

      emit('statechange', { state: 'playing' });
      emit('play', {});

      expect(events).toEqual(['play', 'waiting']);
    });

    it('ends a stall without playing when Playa reports playing while paused', async () => {
      const emit = stubPlaya();
      const media = setup();
      const { state } = await startPlaying(media, emit);

      emit('stall', STALL);
      state.mockReturnValue('paused');
      emit('statechange', { state: 'paused' });
      emit('pause', {});

      const events = recordEvents(media, RECOVERY_EVENTS);

      emit('playing', {});

      expect(media.readyState).toBe(MediaReadyState.HAVE_ENOUGH_DATA);
      expect(events).toEqual(['canplay', 'canplaythrough']);
    });

    it('follows Playa currentTime again once Playa ends during a LOC stall', async () => {
      const emit = stubPlaya();
      const media = setup();
      const { currentTime } = await startPlaying(media, emit, 'canvas');

      emit('stall', STALL);
      currentTime.mockReturnValue(14_000);
      emit('statechange', { state: 'ended' });

      expect(media.currentTime).toBe(14);
    });

    it.each([
      { name: 'the source is cleared', end: (media: OpenMoqAdapter) => (media.source = null) },
      { name: 'it detaches', end: (media: OpenMoqAdapter) => media.detach() },
      {
        name: 'a reload fails',
        end: async (media: OpenMoqAdapter) => {
          vi.spyOn(console, 'warn').mockImplementation(() => {});
          vi.spyOn(Player.prototype, 'load').mockRejectedValue(new Error('Relay unreachable'));
          media.load();
          await flush();
        },
      },
    ])('resets a LOC stall when $name', async ({ end }) => {
      const emit = stubPlaya();
      const media = setup();

      await startPlaying(media, emit, 'canvas');
      emit('stall', STALL);
      await end(media);

      expect(media.readyState).toBe(MediaReadyState.HAVE_NOTHING);
      expect(media.currentTime).toBe(0);
    });
  });
});
