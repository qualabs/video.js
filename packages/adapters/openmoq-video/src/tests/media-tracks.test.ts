import type {
  AudioTrack,
  Level,
  MediaSelectionOptions,
  Player,
  PlayerEventMap,
  PlayerState,
  Program,
  View,
} from '@openmoq/playa';
import { MediaTracksMixin } from '@videojs/media/media-tracks';
import { describe, expect, it, onTestFinished, vi } from 'vite-plus/test';

import { OpenMoqMediaTracksMixin } from '../media-tracks';

// Playa builds `Level.id` from the MSF identity key of the namespace and track name.
function trackId(trackName: string, namespace = 'live'): string {
  return JSON.stringify([[namespace], trackName]);
}

function createLevel(index: number, trackName: string, attributes: Partial<Level> = {}, namespace = 'live'): Level {
  return {
    index,
    trackName,
    id: trackId(trackName, namespace),
    namespace: [namespace],
    label: trackName,
    codec: 'avc1.640028',
    width: 0,
    height: 0,
    bitrate: 0,
    ...attributes,
  };
}

const LEVELS: Level[] = [
  createLevel(0, 'video-1080', { label: '1080p', width: 1920, height: 1080, bitrate: 6_000_000 }),
  createLevel(1, 'video-720', { label: '720p', codec: 'avc1.64001f', width: 1280, height: 720, bitrate: 3_000_000 }),
  createLevel(2, 'video-unsized', { codec: 'avc1.42e01e' }),
];

function createAudioTrack(index: number, trackName: string, attributes: Partial<AudioTrack> = {}): AudioTrack {
  return {
    index,
    trackName,
    id: trackId(trackName),
    namespace: ['live'],
    label: `Audio ${index + 1}`,
    codec: 'opus',
    ...attributes,
  };
}

const BUSY = 'Cannot select media: media selection is busy';
const NO_EVIDENCE = 'MSE presentation evidence is unavailable';
const CANCELLED = 'Media selection cancelled';

/** A selection Playa is preparing, until the test commits, lands or refuses it. */
interface PendingSelection {
  view: string;
  signal: AbortSignal | undefined;
  /** Adopts the view; an abort no longer cancels it. */
  commit(): void;
  /** Commits if needed, frees the selection and resolves. */
  land(): void;
  refuse(cause: Error): void;
}

const AUDIO_TRACKS: AudioTrack[] = [
  createAudioTrack(0, 'audio-en', { label: 'English', language: 'en' }),
  createAudioTrack(1, 'audio-es', { label: 'Español', language: 'es' }),
  createAudioTrack(2, 'audio-commentary'),
];

function createReference() {
  return {
    token: {},
    track: { name: 'audio-en', namespaceFields: ['live'] },
    domain: 'media-time',
    observedSourceTimeUs: 0n,
  };
}

class FakePlayer {
  levels: Level[] = [];
  currentLevel = -1;
  audioTracks: AudioTrack[] = [];
  currentAudioTrack = -1;
  programs: Program[] = [];
  currentProgram: string | null = null;
  currentView: string | null = null;
  state: PlayerState = 'playing';
  autoQuality = true;
  // Playa keeps a pin across a selection change, on the new view's start rung.
  setQuality = vi.fn(async (level: number | 'auto') => {
    this.autoQuality = level === 'auto';
  });
  // Playa emits `audiochange` before the switch resolves.
  selectAudioTrack = vi.fn(async (id: string) => this.adoptAudio(id));
  // Playa adopts the program's first view, emitting programchange then viewchange, before it resolves.
  selectProgram = vi.fn(async (id: string, _options?: MediaSelectionOptions) => this.#selectNow(this.#firstView(id)));
  selectView = vi.fn(async (id: string, _options?: MediaSelectionOptions) => this.#selectNow(id));
  pendingSelections: PendingSelection[] = [];
  #busy = false;
  #placed = true;
  #reference: ReturnType<typeof createReference> | null = createReference();
  #listeners = new Map<string, Set<(data: any) => void>>();

  get mediaTimelineReference() {
    return this.#reference;
  }

  set mediaTimelineReference(reference) {
    this.#reference = reference;
  }

  on<K extends keyof PlayerEventMap>(event: K, handler: (data: PlayerEventMap[K]) => void): () => void {
    const handlers = this.#listeners.get(event) ?? new Set();

    handlers.add(handler);
    this.#listeners.set(event, handlers);

    return () => handlers.delete(handler);
  }

  emit<K extends keyof PlayerEventMap>(event: K, data: PlayerEventMap[K]): void {
    for (const handler of [...(this.#listeners.get(event) ?? [])]) handler(data);
  }

  loadLevels(levels: Level[]): void {
    this.levels = levels;
    this.emit('levelsloaded', { levels });
  }

  /** Playa sets currentLevel before qualitychange */
  switchTo(level: Level): void {
    this.currentLevel = level.index;
    this.emit('qualitychange', { level, auto: false });
  }

  /** Playa scopes levels to the adopted view before programchange and viewchange */
  adoptView(id: string): void {
    const program = this.programs.find((candidate) => candidate.views.some((view) => view.id === id))!;
    const view = program.views.find((candidate) => candidate.id === id)!;
    const programChanged = program.id !== this.currentProgram;

    this.levels = [...view.levels];
    this.currentProgram = program.id;
    this.currentView = id;

    if (programChanged) this.emit('programchange', { program });

    this.emit('viewchange', { view });
  }

  play(): void {
    this.state = 'playing';
    this.emit('play', {});
  }

  pause(): void {
    this.state = 'paused';
    this.emit('pause', {});
  }

  /** Restores the reference and the placement, as the first segment Playa emits after a commit does */
  presentSegment(): void {
    this.#placed = true;
    this.#reference = createReference();
  }

  #selectNow(id: string): void {
    if (!this.#placed) throw new Error(NO_EVIDENCE);

    this.#commit(id);
  }

  /** Playa drops both until a new segment, which arrives at once while playing unless a test presents it */
  #commit(id: string): void {
    this.adoptView(id);
    this.#placed = false;
    this.#reference = null;

    if (this.state === 'playing') this.presentSegment();
  }

  /**
   * Playa holds each selection until it commits and refuses another as busy meanwhile. An abort before the commit
   * cancels it; after a retype the undo keeps Playa busy until `finishUndo()`, with no event.
   */
  deferSelections({ retype = false } = {}): void {
    this.selectProgram.mockImplementation((id, options) => this.#select(this.#firstView(id), options, retype));
    this.selectView.mockImplementation((id, options) => this.#select(id, options, retype));
  }

  finishUndo(): void {
    this.#busy = false;
  }

  #firstView(programId: string): string {
    return this.programs.find((program) => program.id === programId)!.views[0]!.id;
  }

  #select(view: string, options: MediaSelectionOptions | undefined, retype: boolean): Promise<void> {
    const signal = options?.signal;

    if (this.#busy) return Promise.reject(new Error(BUSY));

    if (!this.#placed) return Promise.reject(new Error(NO_EVIDENCE));

    if (signal?.aborted) return Promise.reject(new Error(CANCELLED));

    this.#busy = true;

    return new Promise((resolve, reject) => {
      let committed = false;
      const settle = () => {
        signal?.removeEventListener('abort', onAbort);
        this.pendingSelections = this.pendingSelections.filter((selection) => selection !== pending);
      };
      const onAbort = () => {
        if (committed) return;

        settle();
        this.#busy = retype;
        reject(new Error(CANCELLED));
      };
      const pending: PendingSelection = {
        view,
        signal,
        commit: () => {
          if (committed) return;

          committed = true;
          this.#commit(view);
        },
        land: () => {
          pending.commit();
          settle();
          this.#busy = false;
          resolve();
        },
        refuse: (cause) => {
          settle();
          this.#busy = false;
          reject(cause);
        },
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      this.pendingSelections.push(pending);
    });
  }

  /** Playa sets audioTracks and currentAudioTrack before audiochange */
  adoptAudio(id: string | undefined, audioTracks = this.audioTracks): void {
    this.audioTracks = audioTracks;
    this.currentAudioTrack = audioTracks.findIndex((track) => track.id === id);
    this.emit('audiochange', { track: audioTracks[this.currentAudioTrack]! });
  }

  /** Playa emits audiochangefailed before it rejects */
  rejectNextAudioSwitch(cause: Error): void {
    this.selectAudioTrack.mockImplementationOnce(async (trackId: string) => {
      this.emit('audiochangefailed', { trackId, message: cause.message });
      throw cause;
    });
  }

  pendNextAudioSwitch() {
    const pending = { resolve: () => {}, reject: (_cause: Error) => {} };

    this.selectAudioTrack.mockImplementationOnce(
      (id: string) =>
        new Promise<void>((resolve, reject) => {
          pending.resolve = () => {
            this.adoptAudio(id);
            resolve();
          };
          pending.reject = (cause: Error) => {
            this.emit('audiochangefailed', { trackId: id, message: cause.message });
            reject(cause);
          };
        })
    );

    return pending;
  }
}

class FakeHost extends EventTarget {
  engine: Player | null = null;

  detach(): void {}

  destroy(): void {
    this.detach();
  }
}

const OpenMoqMediaTracks = OpenMoqMediaTracksMixin(MediaTracksMixin(FakeHost));

function load(media: InstanceType<typeof OpenMoqMediaTracks>): FakePlayer {
  const player = new FakePlayer();

  // SAFETY: the fake covers the Player API the mixin uses.
  media.engine = player as unknown as Player;
  media.dispatchEvent(new Event('loadstart'));

  return player;
}

function withLevel4k(levels: Level[]): Level[] {
  const level4k = createLevel(0, 'video-2160', { label: '2160p', width: 3840, height: 2160, bitrate: 12_000_000 });

  return [level4k, ...levels].map((level, index) => ({ ...level, index }));
}

function flush(): Promise<void> {
  return Promise.resolve();
}

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function useFakeTimers(): void {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

// The adapter fires `loadedmetadata` on Playa's `ready`, before the first audio track is adopted.
function loadAudioTracks(
  media: InstanceType<typeof OpenMoqMediaTracks>,
  player: FakePlayer,
  audioTracks = AUDIO_TRACKS
): void {
  player.audioTracks = audioTracks;
  media.dispatchEvent(new Event('loadedmetadata'));
}

// Writes every track, as the store does.
function enableAudioTrack(media: InstanceType<typeof OpenMoqMediaTracks>, index: number): void {
  for (const [trackIndex, audioTrack] of [...media.audioTracks].entries()) audioTrack.enabled = trackIndex === index;
}

function enabledAudioTracks(media: InstanceType<typeof OpenMoqMediaTracks>): (string | undefined)[] {
  return [...media.audioTracks].filter((audioTrack) => audioTrack.enabled).map(({ id }) => id);
}

describe('OpenMoqMediaTracksMixin', () => {
  it('lists the levels under one selected main track, reading 0 as missing', () => {
    const media = new OpenMoqMediaTracks();
    const player = load(media);

    player.loadLevels(LEVELS);

    expect(media.videoTracks.length).toBe(1);
    expect(media.videoTracks[0]?.kind).toBe('main');
    expect(media.videoTracks[0]?.selected).toBe(true);
    expect(
      [...media.videoRenditions].map(({ id, width, height, codec, bitrate }) => ({ id, width, height, codec, bitrate }))
    ).toEqual([
      { id: trackId('video-1080'), width: 1920, height: 1080, codec: 'avc1.640028', bitrate: 6_000_000 },
      { id: trackId('video-720'), width: 1280, height: 720, codec: 'avc1.64001f', bitrate: 3_000_000 },
      { id: trackId('video-unsized'), width: undefined, height: undefined, codec: 'avc1.42e01e', bitrate: undefined },
    ]);
  });

  it('lists the levels on loadedmetadata, and keeps the list when levelsloaded announces the same set', async () => {
    const media = new OpenMoqMediaTracks();
    const player = load(media);

    player.levels = LEVELS;
    media.dispatchEvent(new Event('loadedmetadata'));
    media.videoRenditions.selectedIndex = 1;
    await flush();
    player.loadLevels(LEVELS);

    expect(media.videoRenditions.length).toBe(3);
    expect(media.videoRenditions.selectedIndex).toBe(1);
  });

  it('switches to the level of the selected rendition', async () => {
    const media = new OpenMoqMediaTracks();
    const player = load(media);

    player.loadLevels(LEVELS);
    media.videoRenditions.selectedIndex = 2;
    await flush();

    expect(player.setQuality).toHaveBeenCalledWith(2);
  });

  it('switches to the picked level after Playa replaced its levels without an announcement', async () => {
    const media = new OpenMoqMediaTracks();
    const player = load(media);

    player.loadLevels([LEVELS[0]!, LEVELS[1]!]);
    player.levels = withLevel4k([LEVELS[0]!, LEVELS[1]!]);
    media.videoRenditions.selectedIndex = 1;
    await flush();

    expect(player.setQuality).toHaveBeenCalledWith(2);
  });

  it('returns to automatic quality when no rendition is selected', async () => {
    const media = new OpenMoqMediaTracks();
    const player = load(media);

    player.loadLevels(LEVELS);
    media.videoRenditions.selectedIndex = 1;
    await flush();
    media.videoRenditions.selectedIndex = -1;
    await flush();

    expect(player.setQuality).toHaveBeenLastCalledWith('auto');
  });

  describe('when the levels change', () => {
    const LEVELS_WITHOUT_1080 = [LEVELS[1]!, LEVELS[2]!].map((level, index) => ({ ...level, index }));

    it('keeps the pinned level selected while Playa renumbers it, without switching again', async () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      player.loadLevels(LEVELS);
      media.videoRenditions.selectedIndex = 1;
      await flush();
      player.loadLevels(LEVELS_WITHOUT_1080);
      await flush();

      expect(media.videoRenditions.getRenditionById(trackId('video-720'))?.selected).toBe(true);
      expect(player.setQuality).toHaveBeenCalledTimes(1);
    });

    it('lists a level added mid-stream in bitrate order', () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      player.loadLevels([LEVELS[0]!, LEVELS[1]!]);
      player.loadLevels(withLevel4k([LEVELS[0]!, LEVELS[1]!]));

      expect([...media.videoRenditions].map(({ id }) => id)).toEqual([
        trackId('video-2160'),
        trackId('video-1080'),
        trackId('video-720'),
      ]);
    });

    it('refreshes the attributes of a level that keeps its identity', () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      player.loadLevels(LEVELS);
      player.loadLevels([LEVELS[0]!, { ...LEVELS[1]!, bitrate: 2_500_000 }, LEVELS[2]!]);

      expect([...media.videoRenditions].map(({ id, bitrate }) => ({ id, bitrate }))).toEqual([
        { id: trackId('video-1080'), bitrate: 6_000_000 },
        { id: trackId('video-720'), bitrate: 2_500_000 },
        { id: trackId('video-unsized'), bitrate: undefined },
      ]);
    });

    it('carries the selected and active rendition over when it moves', async () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);
      const updated = withLevel4k(LEVELS);

      player.loadLevels(LEVELS);
      media.videoRenditions.selectedIndex = 1;
      await flush();
      player.switchTo(LEVELS[1]!);
      player.currentLevel = 2;
      player.loadLevels(updated);
      await flush();

      expect([...media.videoRenditions].map(({ id, selected, active }) => ({ id, selected, active }))).toEqual([
        { id: trackId('video-2160'), selected: false, active: false },
        { id: trackId('video-1080'), selected: false, active: false },
        { id: trackId('video-720'), selected: true, active: true },
        { id: trackId('video-unsized'), selected: false, active: false },
      ]);
      expect(player.setQuality).toHaveBeenCalledTimes(1);
    });

    it('returns to automatic quality when the pinned level is gone', async () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      player.loadLevels(LEVELS);
      media.videoRenditions.selectedIndex = 0;
      await flush();
      player.loadLevels(LEVELS_WITHOUT_1080);
      await flush();

      expect(media.videoRenditions.selectedIndex).toBe(-1);
      expect(player.setQuality).toHaveBeenLastCalledWith('auto');
    });

    it('keeps the renditions when the same levels are announced again', () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      player.loadLevels(LEVELS);

      const renditions = [...media.videoRenditions];

      player.loadLevels(LEVELS.map((level) => ({ ...level })));

      expect(media.videoRenditions.length).toBe(renditions.length);
      expect([...media.videoRenditions].every((rendition, index) => rendition === renditions[index])).toBe(true);
    });

    it('drops the lowest rendition when it leaves the catalog', () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      player.loadLevels(LEVELS);
      player.loadLevels([LEVELS[0]!, LEVELS[1]!]);

      expect([...media.videoRenditions].map(({ id }) => id)).toEqual([trackId('video-1080'), trackId('video-720')]);
    });

    it('tells apart levels that share a track name across namespaces', async () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);
      const levels = [
        createLevel(0, 'video', { width: 1920, height: 1080, bitrate: 6_000_000 }, 'main'),
        createLevel(1, 'video', { width: 1280, height: 720, bitrate: 3_000_000 }, 'backup'),
      ];

      player.loadLevels(levels);
      media.videoRenditions.selectedIndex = 1;
      await flush();
      player.switchTo(levels[1]!);

      expect([...media.videoRenditions].map(({ height, active }) => ({ height, active }))).toEqual([
        { height: 1080, active: false },
        { height: 720, active: true },
      ]);
      expect(player.setQuality).toHaveBeenCalledWith(1);
    });

    it('adds no video track for a stream without video levels', () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      player.loadLevels([]);

      expect(media.videoTracks.length).toBe(0);
    });

    it('refuses a pick Playa already dropped: restores the previous one and drops it from the list', async () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      player.loadLevels(LEVELS);

      media.videoRenditions.selectedIndex = 1;
      await settle();
      player.levels = [LEVELS[1]!, LEVELS[2]!].map((level, index) => ({ ...level, index }));
      media.videoRenditions.selectedIndex = 0;
      await settle();

      expect([...media.videoRenditions].map(({ id, selected }) => ({ id, selected }))).toEqual([
        { id: trackId('video-720'), selected: true },
        { id: trackId('video-unsized'), selected: false },
      ]);
      expect(player.setQuality.mock.calls).toEqual([[1]]);
    });

    it('returns to automatic quality when the video levels come back after going empty under a pin', async () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      player.loadLevels(LEVELS);
      media.videoRenditions.selectedIndex = 1;
      await flush();
      player.loadLevels([]);
      player.loadLevels(LEVELS);
      await flush();

      expect(media.videoRenditions.selectedIndex).toBe(-1);
      expect(player.setQuality).toHaveBeenLastCalledWith('auto');

      media.videoRenditions.selectedIndex = 1;
      await flush();

      expect(player.setQuality).toHaveBeenLastCalledWith(1);
    });

    it('leaves automatic quality alone', async () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      player.loadLevels(LEVELS);
      player.loadLevels(LEVELS_WITHOUT_1080);
      await flush();

      expect(media.videoRenditions.selectedIndex).toBe(-1);
      expect(player.setQuality).not.toHaveBeenCalled();
    });
  });

  describe('when Playa rejects a switch', () => {
    const cause = new Error('Cannot select a track while a switch is committing');

    function setup() {
      const media = new OpenMoqMediaTracks();
      const player = load(media);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      player.loadLevels(LEVELS);
      onTestFinished(() => warn.mockRestore());

      return { media, player, warn };
    }

    it('returns to automatic quality when it was in use, with a warning', async () => {
      const { media, player, warn } = setup();

      player.setQuality.mockRejectedValueOnce(cause);
      media.videoRenditions.selectedIndex = 1;
      await settle();

      expect(warn).toHaveBeenCalledWith('[openmoq-video] Failed to switch the video rendition.', cause);
      expect(media.videoRenditions.selectedIndex).toBe(-1);
      expect(player.setQuality).toHaveBeenLastCalledWith('auto');
    });

    it.each([
      ['before', 0, 1],
      ['after', 2, 1],
    ])(
      'selects the previous rendition, listed %s the rejected one, again without switching to it',
      async (_order, previous, rejected) => {
        const { media, player } = setup();

        media.videoRenditions.selectedIndex = previous;
        await settle();
        player.setQuality.mockRejectedValueOnce(cause);
        media.videoRenditions.selectedIndex = rejected;
        await settle();

        expect([...media.videoRenditions].map((rendition) => rendition.selected)).toEqual(
          LEVELS.map((_level, index) => index === previous)
        );
        expect(player.setQuality.mock.calls).toEqual([[previous], [rejected]]);
      }
    );

    it('returns to automatic quality when the previous rendition is gone', async () => {
      const { media, player } = setup();

      media.videoRenditions.selectedIndex = 0;
      await settle();
      player.levels = [LEVELS[1]!, LEVELS[2]!].map((level, index) => ({ ...level, index }));
      player.setQuality.mockRejectedValueOnce(cause);
      media.videoRenditions.selectedIndex = 1;
      await settle();

      expect(media.videoRenditions.selectedIndex).toBe(-1);
      expect(player.setQuality).toHaveBeenLastCalledWith('auto');
    });

    it('ignores a rejection from the previous Player', async () => {
      const { media, player } = setup();
      let reject: (reason: Error) => void = () => {};

      player.setQuality.mockImplementationOnce(
        () =>
          new Promise((_resolve, rejectSwitch) => {
            reject = rejectSwitch;
          })
      );
      media.videoRenditions.selectedIndex = 1;
      await settle();

      const next = load(media);

      next.loadLevels(LEVELS);
      media.videoRenditions.selectedIndex = 1;
      await settle();
      reject(cause);
      await settle();

      expect(media.videoRenditions.selectedIndex).toBe(1);
      expect(next.setQuality.mock.calls).toEqual([[1]]);
    });

    it('keeps a rendition picked while the rejected switch was pending', async () => {
      const { media, player } = setup();
      let reject: (reason: Error) => void = () => {};

      player.setQuality.mockImplementationOnce(
        () =>
          new Promise((_resolve, rejectSwitch) => {
            reject = rejectSwitch;
          })
      );
      media.videoRenditions.selectedIndex = 1;
      await settle();
      media.videoRenditions.selectedIndex = 2;
      await settle();
      reject(cause);
      await settle();

      expect(media.videoRenditions.selectedIndex).toBe(2);
      expect(player.setQuality.mock.calls).toEqual([[1], [2]]);
    });
  });

  it('does not switch while Playa has no levels', async () => {
    const media = new OpenMoqMediaTracks();
    const player = load(media);

    player.loadLevels(LEVELS);
    player.levels = [];
    media.videoRenditions.selectedIndex = 1;
    await flush();

    expect(player.setQuality).not.toHaveBeenCalled();
  });

  it('marks the level Playa adopts once the first frame is rendered, and follows qualitychange', async () => {
    const media = new OpenMoqMediaTracks();
    const player = load(media);

    player.loadLevels(LEVELS);

    expect([...media.videoRenditions].map((rendition) => rendition.active)).toEqual([false, false, false]);

    player.currentLevel = 1;
    media.dispatchEvent(new Event('loadeddata'));

    expect([...media.videoRenditions].map((rendition) => rendition.active)).toEqual([false, true, false]);

    player.switchTo(LEVELS[2]!);
    await flush();

    expect([...media.videoRenditions].map((rendition) => rendition.active)).toEqual([false, false, true]);
  });

  it('marks the current level when the same levels are announced again', () => {
    const media = new OpenMoqMediaTracks();
    const player = load(media);

    player.loadLevels(LEVELS);
    player.currentLevel = 1;
    player.loadLevels(LEVELS);

    expect([...media.videoRenditions].map((rendition) => rendition.active)).toEqual([false, true, false]);
  });

  it('re-reads levels that changed without an announcement before marking the active one', () => {
    const media = new OpenMoqMediaTracks();
    const player = load(media);
    const updated = withLevel4k([LEVELS[0]!, LEVELS[1]!]);

    player.loadLevels([LEVELS[0]!, LEVELS[1]!]);
    player.levels = updated;
    player.switchTo(updated[1]!);

    expect(media.videoRenditions.length).toBe(3);
    expect([...media.videoRenditions].filter((rendition) => rendition.active).map(({ height }) => height)).toEqual([
      1080,
    ]);
  });

  it('announces the renditions it removes', async () => {
    const media = new OpenMoqMediaTracks();
    const player = load(media);
    const onRemoveRendition = vi.fn();

    player.loadLevels(LEVELS);
    media.videoRenditions.addEventListener('removerendition', onRemoveRendition);
    media.dispatchEvent(new Event('emptied'));
    await flush();

    expect(onRemoveRendition).toHaveBeenCalledTimes(LEVELS.length);
  });

  it.each([
    ['loadstart', load],
    ['emptied', (media: InstanceType<typeof OpenMoqMediaTracks>) => media.dispatchEvent(new Event('emptied'))],
    ['detach', (media: InstanceType<typeof OpenMoqMediaTracks>) => media.detach()],
    ['destroy', (media: InstanceType<typeof OpenMoqMediaTracks>) => media.destroy()],
  ])('clears the lists and stops listening to the previous Player on %s', (_type, replace) => {
    const media = new OpenMoqMediaTracks();
    const player = load(media);

    player.loadLevels(LEVELS);
    loadAudioTracks(media, player);
    replace(media);
    player.loadLevels(LEVELS);
    player.adoptAudio(AUDIO_TRACKS[0]!.id);

    expect(media.videoTracks.length).toBe(0);
    expect(media.videoRenditions.length).toBe(0);
    expect(media.audioTracks.length).toBe(0);
  });

  describe('audioTracks', () => {
    it('lists Playa audio tracks on loadedmetadata as main tracks, none enabled before the first adoption', () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      loadAudioTracks(media, player);

      expect(
        [...media.audioTracks].map(({ id, kind, label, language, enabled }) => ({ id, kind, label, language, enabled }))
      ).toEqual([
        { id: trackId('audio-en'), kind: 'main', label: 'English', language: 'en', enabled: false },
        { id: trackId('audio-es'), kind: 'main', label: 'Español', language: 'es', enabled: false },
        { id: trackId('audio-commentary'), kind: 'main', label: 'Audio 3', language: '', enabled: false },
      ]);
    });

    it('enables the track of the first audiochange, which comes after loadedmetadata', () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      loadAudioTracks(media, player);

      expect(enabledAudioTracks(media)).toEqual([]);

      player.adoptAudio(AUDIO_TRACKS[1]!.id);

      expect(enabledAudioTracks(media)).toEqual([trackId('audio-es')]);
    });

    it('enables the playing track when it is already adopted at loadedmetadata', () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      player.currentAudioTrack = 1;
      loadAudioTracks(media, player);

      expect(enabledAudioTracks(media)).toEqual([trackId('audio-es')]);
    });

    it('keeps the tracks when Playa adopts audio from the same set', () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      loadAudioTracks(media, player);

      const audioTracks = [...media.audioTracks];

      player.adoptAudio(
        AUDIO_TRACKS[0]!.id,
        AUDIO_TRACKS.map((track) => ({ ...track }))
      );

      expect([...media.audioTracks].every((audioTrack, index) => audioTrack === audioTracks[index])).toBe(true);
    });

    it('re-reads tracks Playa replaced without an announcement before enabling the adopted one', () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);
      const updated = [
        createAudioTrack(0, 'audio-fr', { label: 'Français', language: 'fr' }),
        ...AUDIO_TRACKS.map((track) => ({ ...track, index: track.index + 1 })),
      ];

      loadAudioTracks(media, player);
      player.adoptAudio(AUDIO_TRACKS[0]!.id);
      player.adoptAudio(updated[1]!.id, updated);

      expect([...media.audioTracks].map(({ label, enabled }) => ({ label, enabled }))).toEqual([
        { label: 'Français', enabled: false },
        { label: 'English', enabled: true },
        { label: 'Español', enabled: false },
        { label: 'Audio 3', enabled: false },
      ]);
    });

    it('re-reads tracks Playa replaced without an announcement when it announces its levels', () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      loadAudioTracks(media, player);
      player.audioTracks = [AUDIO_TRACKS[1]!].map((track, index) => ({ ...track, index }));
      player.loadLevels(LEVELS);

      expect([...media.audioTracks].map(({ id }) => id)).toEqual([trackId('audio-es')]);
    });

    it('replaces a track Playa swapped for another id with the same label and language', () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);
      const swapped = createAudioTrack(2, 'audio-other');

      loadAudioTracks(media, player);
      player.adoptAudio(AUDIO_TRACKS[0]!.id, [AUDIO_TRACKS[0]!, AUDIO_TRACKS[1]!, swapped]);

      expect(media.audioTracks[2]).toMatchObject({ id: trackId('audio-other'), label: 'Audio 3', language: '' });
    });

    it.each([
      ['label', { label: 'Spanish' }],
      ['language', { language: 'es-AR' }],
    ])('refreshes the %s of a track that keeps its identity', (_attribute, attributes) => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);
      const updated = { ...AUDIO_TRACKS[1]!, ...attributes };

      loadAudioTracks(media, player);
      player.adoptAudio(AUDIO_TRACKS[0]!.id, [AUDIO_TRACKS[0]!, updated, AUDIO_TRACKS[2]!]);

      expect(media.audioTracks[1]).toMatchObject({ label: updated.label, language: updated.language });
    });

    it('switches with the Playa id of the enabled track, and keeps it enabled after the adoption', async () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      loadAudioTracks(media, player);
      player.adoptAudio(AUDIO_TRACKS[0]!.id);
      enableAudioTrack(media, 1);
      await settle();

      expect(player.selectAudioTrack.mock.calls).toEqual([[trackId('audio-es')]]);
      expect(enabledAudioTracks(media)).toEqual([trackId('audio-es')]);
    });

    it('switches to a track enabled next to the playing one, and disables the playing one', async () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      loadAudioTracks(media, player);
      player.adoptAudio(AUDIO_TRACKS[0]!.id);
      player.pendNextAudioSwitch();
      media.audioTracks[2]!.enabled = true;
      await settle();

      expect(player.selectAudioTrack.mock.calls).toEqual([[trackId('audio-commentary')]]);
      expect(enabledAudioTracks(media)).toEqual([trackId('audio-commentary')]);
    });

    it('enables the playing track of a new Player listed while a pick of the previous one was pending', async () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      loadAudioTracks(media, player);
      player.adoptAudio(AUDIO_TRACKS[0]!.id);
      player.pendNextAudioSwitch();
      enableAudioTrack(media, 1);
      await settle();

      const next = load(media);

      next.currentAudioTrack = 0;
      loadAudioTracks(media, next);

      expect(enabledAudioTracks(media)).toEqual([trackId('audio-en')]);
    });

    it('keeps the requested track enabled while the switch is pending, without requesting it again', async () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      loadAudioTracks(media, player);
      player.adoptAudio(AUDIO_TRACKS[0]!.id);
      player.pendNextAudioSwitch();
      enableAudioTrack(media, 1);
      await settle();
      media.audioTracks.dispatchEvent(new Event('change'));
      await settle();

      expect(enabledAudioTracks(media)).toEqual([trackId('audio-es')]);
      expect(player.selectAudioTrack).toHaveBeenCalledTimes(1);
    });

    it('enables the track Playa adopts while a switch is pending, without switching again', async () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      loadAudioTracks(media, player);
      player.adoptAudio(AUDIO_TRACKS[0]!.id);
      player.pendNextAudioSwitch();
      enableAudioTrack(media, 1);
      await settle();
      player.adoptAudio(AUDIO_TRACKS[2]!.id);
      await settle();

      expect(enabledAudioTracks(media)).toEqual([trackId('audio-commentary')]);
      expect(player.selectAudioTrack).toHaveBeenCalledTimes(1);
    });

    it('re-enables the playing track on a change that enables no other track, without switching', async () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      loadAudioTracks(media, player);
      player.adoptAudio(AUDIO_TRACKS[0]!.id);
      await settle();
      media.audioTracks.dispatchEvent(new Event('change'));
      media.audioTracks[0]!.enabled = false;
      await settle();

      expect(enabledAudioTracks(media)).toEqual([trackId('audio-en')]);
      expect(player.selectAudioTrack).not.toHaveBeenCalled();
    });

    it('re-enables the playing track on a pick of a track without a Playa id, and still follows the next pick', async () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);
      // Playa leaves out `id`, `trackName` and `namespace` while the namespace is unresolved.
      const unresolved: AudioTrack = { index: 1, label: 'Audio 2', codec: 'opus' };

      loadAudioTracks(media, player, [AUDIO_TRACKS[0]!, unresolved, { ...AUDIO_TRACKS[1]!, index: 2 }]);

      expect(enabledAudioTracks(media)).toEqual([]);

      player.adoptAudio(AUDIO_TRACKS[0]!.id);
      media.audioTracks[1]!.enabled = true;
      await settle();

      expect(media.audioTracks[1]?.id).toBeUndefined();
      expect(enabledAudioTracks(media)).toEqual([trackId('audio-en')]);
      expect(player.selectAudioTrack).not.toHaveBeenCalled();

      media.audioTracks[1]!.enabled = true;
      media.audioTracks[2]!.enabled = true;
      await settle();

      expect(player.selectAudioTrack.mock.calls).toEqual([[trackId('audio-es')]]);
    });

    it('refuses a pick Playa already dropped: keeps the playing track and drops the pick from the list', async () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      loadAudioTracks(media, player);
      player.adoptAudio(AUDIO_TRACKS[0]!.id);
      player.audioTracks = [AUDIO_TRACKS[0]!, { ...AUDIO_TRACKS[2]!, index: 1 }];
      enableAudioTrack(media, 1);
      await settle();

      expect([...media.audioTracks].map(({ id, enabled }) => ({ id, enabled }))).toEqual([
        { id: trackId('audio-en'), enabled: true },
        { id: trackId('audio-commentary'), enabled: false },
      ]);
      expect(player.selectAudioTrack).not.toHaveBeenCalled();
    });

    it('announces the tracks it removes', async () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);
      const onRemoveTrack = vi.fn();

      loadAudioTracks(media, player);
      media.audioTracks.addEventListener('removetrack', onRemoveTrack);
      media.dispatchEvent(new Event('emptied'));
      await flush();

      expect(onRemoveTrack).toHaveBeenCalledTimes(AUDIO_TRACKS.length);
    });

    describe('when Playa rejects a switch', () => {
      const cause = new Error('Audio timelines have no proven relationship; an explicit timeline mapping is required');

      function setup() {
        const media = new OpenMoqMediaTracks();
        const player = load(media);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        loadAudioTracks(media, player);
        player.adoptAudio(AUDIO_TRACKS[0]!.id);
        onTestFinished(() => warn.mockRestore());

        return { media, player, warn };
      }

      it('enables the playing track again, with a warning, without switching to it', async () => {
        const { media, player, warn } = setup();

        player.rejectNextAudioSwitch(cause);
        enableAudioTrack(media, 1);
        await settle();

        expect(warn).toHaveBeenCalledWith('[openmoq-video] Failed to switch the audio track.', cause);
        expect(enabledAudioTracks(media)).toEqual([trackId('audio-en')]);
        expect(player.selectAudioTrack.mock.calls).toEqual([[trackId('audio-es')]]);
      });

      it('keeps a track picked while the rejected switch was pending', async () => {
        const { media, player } = setup();
        const pending = player.pendNextAudioSwitch();

        enableAudioTrack(media, 1);
        await settle();
        player.pendNextAudioSwitch();
        enableAudioTrack(media, 2);
        await settle();
        pending.reject(cause);
        await settle();

        expect(enabledAudioTracks(media)).toEqual([trackId('audio-commentary')]);
        expect(player.selectAudioTrack.mock.calls).toEqual([[trackId('audio-es')], [trackId('audio-commentary')]]);
      });

      it('ignores a rejection from the previous Player', async () => {
        const { media, player } = setup();
        const pending = player.pendNextAudioSwitch();

        enableAudioTrack(media, 1);
        await settle();

        const next = load(media);

        loadAudioTracks(media, next);
        next.adoptAudio(AUDIO_TRACKS[0]!.id);
        next.pendNextAudioSwitch();
        enableAudioTrack(media, 1);
        await settle();
        pending.reject(cause);
        await settle();

        expect(enabledAudioTracks(media)).toEqual([trackId('audio-es')]);
        expect(next.selectAudioTrack.mock.calls).toEqual([[trackId('audio-es')]]);
      });
    });
  });

  describe('videoTracks', () => {
    function createView(id: string, label: string, levels: Level[], altGroup?: number): View {
      return { id, label, levels, ...(altGroup === undefined ? {} : { altGroup }) };
    }

    const BOOTH = createView('booth', 'Commentator Booth', [LEVELS[1]!], 10);
    const MAIN = createView('main', 'Main Camera', [LEVELS[0]!, LEVELS[1]!], 20);
    const TACTICAL = createView(
      'tactical',
      'View 21',
      [createLevel(0, 'tactical-360', { label: '360p', height: 360 })],
      21
    );
    const PROGRAMS: Program[] = [
      { id: 'rg1', label: 'Program 1', renderGroup: 1, views: [BOOTH], audioTracks: [] },
      { id: 'rg2', label: 'Program 2', renderGroup: 2, views: [MAIN, TACTICAL], audioTracks: [] },
    ];

    function setup() {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      player.programs = PROGRAMS;
      player.adoptView('booth');
      media.dispatchEvent(new Event('loadeddata'));

      return { media, player };
    }

    it('lists one track per view of every program, labelled from the catalog or the levels', () => {
      const { media } = setup();

      expect([...media.videoTracks].map(({ id, kind, label, selected }) => ({ id, kind, label, selected }))).toEqual([
        { id: 'booth', kind: 'main', label: 'Commentator Booth', selected: true },
        { id: 'main', kind: 'alternative', label: 'Main Camera', selected: false },
        { id: 'tactical', kind: 'alternative', label: '360p', selected: false },
      ]);
      expect([...media.videoRenditions].map(({ id }) => id)).toEqual([trackId('video-720')]);
    });

    it('numbers unlabelled views whose levels read the same, and names the program of a repeated catalog label', () => {
      const media = new OpenMoqMediaTracks();
      const player = load(media);

      player.programs = [
        {
          ...PROGRAMS[0]!,
          views: [createView('a', 'View 10', [LEVELS[1]!], 10), createView('b', 'Main Camera', [LEVELS[0]!], 11)],
        },
        {
          ...PROGRAMS[1]!,
          views: [createView('c', 'View 20', [LEVELS[1]!], 20), createView('d', 'Main Camera', [LEVELS[0]!], 21)],
        },
      ];
      player.adoptView('a');

      expect([...media.videoTracks].map(({ label }) => label)).toEqual([
        'Video 1',
        'Main Camera (Program 1)',
        'Video 3',
        'Main Camera (Program 2)',
      ]);
    });

    it('selects a view of another program with selectProgram, then selectView, and lists its renditions', async () => {
      const { media, player } = setup();

      media.videoTracks.getTrackById('tactical')!.selected = true;
      await settle();

      expect(player.selectProgram.mock.calls.map(([id]) => id)).toEqual(['rg2']);
      expect(player.selectView.mock.calls.map(([id]) => id)).toEqual(['tactical']);
      expect(media.videoTracks.getTrackById('tactical')!.selected).toBe(true);
      expect([...media.videoRenditions].map(({ id }) => id)).toEqual([trackId('tactical-360')]);
    });

    it('selects a view of the same program with selectView only', async () => {
      const { media, player } = setup();

      player.adoptView('main');
      media.videoTracks.getTrackById('tactical')!.selected = true;
      await settle();

      expect(player.selectProgram).not.toHaveBeenCalled();
      expect(player.selectView.mock.calls.map(([id]) => id)).toEqual(['tactical']);
    });

    it('re-selects the playing view when Playa rejects the switch, without retrying', async () => {
      const { media, player } = setup();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const cause = new Error('View does not belong to the active program');

      onTestFinished(() => warn.mockRestore());
      player.selectProgram.mockRejectedValueOnce(cause);
      media.videoTracks.getTrackById('main')!.selected = true;
      await settle();

      expect(media.videoTracks.getTrackById('booth')!.selected).toBe(true);
      expect([...media.videoRenditions].map(({ id }) => id)).toEqual([trackId('video-720')]);
      expect(player.selectProgram).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledExactlyOnceWith('[openmoq-video] Failed to switch the video track.', cause);
    });

    it('reads the timeline reference again when Playa adopts the audio, so a pick of another program while paused is sent', async () => {
      useFakeTimers();

      const media = new OpenMoqMediaTracks();
      const player = load(media);
      const reference = createReference();
      const armed = new Set<string>();
      const observed = new Set<string>();

      // Playa's reference follows the adopted audio, else the video. A read arms that output, observed only while playing.
      Object.defineProperty(player, 'mediaTimelineReference', {
        get: () => {
          const output = player.currentAudioTrack >= 0 ? 'audio' : 'video';

          armed.add(output);
          return observed.has(output) ? reference : null;
        },
      });
      player.programs = PROGRAMS;
      player.adoptView('booth');
      loadAudioTracks(media, player);
      player.adoptAudio(AUDIO_TRACKS[0]!.id);
      media.dispatchEvent(new Event('loadeddata'));

      for (const output of armed) observed.add(output);

      media.videoTracks.getTrackById('main')!.selected = true;
      await vi.advanceTimersByTimeAsync(0);

      expect(player.selectProgram).toHaveBeenCalledExactlyOnceWith(
        'rg2',
        expect.objectContaining({ timeline: expect.objectContaining({ referenceToken: reference.token }) })
      );
    });

    describe('when the viewer picks again during a switch', () => {
      function pick(media: InstanceType<typeof OpenMoqMediaTracks>, id: string): Promise<void> {
        media.videoTracks.getTrackById(id)!.selected = true;
        return settle();
      }

      function selectedTrack(media: InstanceType<typeof OpenMoqMediaTracks>): string | undefined {
        return media.videoTracks[media.videoTracks.selectedIndex]?.id;
      }

      it('cancels the switch in flight and lands the latest pick, ignoring a repeat of it', async () => {
        const { media, player } = setup();

        player.deferSelections();
        await pick(media, 'main');

        const [first] = player.pendingSelections;

        await pick(media, 'tactical');
        media.videoTracks.getTrackById('booth')!.selected = true;
        await pick(media, 'tactical');

        expect(first!.signal?.aborted).toBe(true);
        expect(player.pendingSelections).toHaveLength(1);

        player.pendingSelections[0]!.land();
        await settle();
        player.pendingSelections[0]!.land();
        await settle();

        expect(player.selectProgram.mock.calls.map(([id]) => id)).toEqual(['rg2', 'rg2']);
        expect(player.selectView.mock.calls.map(([id]) => id)).toEqual(['tactical']);
        expect(player.currentView).toBe('tactical');
        expect(selectedTrack(media)).toBe('tactical');
        expect([...media.videoRenditions].map(({ id }) => id)).toEqual([trackId('tactical-360')]);
      });

      it('stays on the playing view picked again before the switch commits', async () => {
        const { media, player } = setup();

        player.deferSelections();
        await pick(media, 'main');
        await pick(media, 'booth');
        player.emit('viewchange', { view: BOOTH });
        await settle();

        expect(player.pendingSelections).toHaveLength(0);
        expect(player.selectProgram).toHaveBeenCalledOnce();
        expect(player.selectView).not.toHaveBeenCalled();
        expect(player.currentView).toBe('booth');
        expect(selectedTrack(media)).toBe('booth');
      });

      it('switches back to the playing view picked again after the switch committed', async () => {
        const { media, player } = setup();

        player.deferSelections();
        await pick(media, 'main');
        player.pendingSelections[0]!.commit();
        await pick(media, 'booth');
        player.pendingSelections[0]!.land();
        await settle();
        player.pendingSelections[0]!.land();
        await settle();

        expect(player.selectProgram.mock.calls.map(([id]) => id)).toEqual(['rg2', 'rg1']);
        expect(player.currentView).toBe('booth');
        expect(selectedTrack(media)).toBe('booth');
      });

      it('does not select the view of a program switch superseded between the two steps', async () => {
        const { media, player } = setup();

        player.deferSelections();
        await pick(media, 'tactical');
        player.pendingSelections[0]!.commit();
        await pick(media, 'main');
        player.pendingSelections[0]!.land();
        await settle();

        expect(player.selectProgram.mock.calls.map(([id]) => id)).toEqual(['rg2']);
        expect(player.selectView).not.toHaveBeenCalled();
        expect(player.currentView).toBe('main');
        expect(selectedTrack(media)).toBe('main');
      });

      it('lands a pick that cancelled a retype once Playa ends the undo, on the retry timer', async () => {
        useFakeTimers();

        const { media, player } = setup();

        player.deferSelections({ retype: true });
        media.videoTracks.getTrackById('main')!.selected = true;
        await vi.advanceTimersByTimeAsync(0);
        media.videoTracks.getTrackById('tactical')!.selected = true;
        await vi.advanceTimersByTimeAsync(0);

        expect(player.selectProgram).toHaveBeenCalledTimes(2);
        expect(player.pendingSelections).toHaveLength(0);

        player.finishUndo();
        await vi.advanceTimersByTimeAsync(100);
        player.pendingSelections[0]!.land();
        await vi.advanceTimersByTimeAsync(0);
        player.pendingSelections[0]!.land();
        await vi.advanceTimersByTimeAsync(0);

        expect(player.selectProgram).toHaveBeenCalledTimes(3);
        expect(player.selectView.mock.calls.map(([id]) => id)).toEqual(['tactical']);
        expect(selectedTrack(media)).toBe('tactical');
      });
    });

    describe('before the first frame', () => {
      function setupBeforeFirstFrame() {
        const media = new OpenMoqMediaTracks();
        const player = load(media);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        onTestFinished(() => warn.mockRestore());
        player.programs = PROGRAMS;
        player.adoptView('booth');
        media.dispatchEvent(new Event('loadedmetadata'));

        return { media, player, warn };
      }

      it('holds a pick until the first frame, then sends it with a timeline map', async () => {
        const { media, player } = setupBeforeFirstFrame();

        media.videoTracks.getTrackById('main')!.selected = true;
        await settle();

        expect(player.selectProgram).not.toHaveBeenCalled();
        expect(media.videoTracks.getTrackById('main')!.selected).toBe(true);

        media.dispatchEvent(new Event('loadeddata'));
        await settle();

        expect(player.selectProgram).toHaveBeenCalledExactlyOnceWith(
          'rg2',
          expect.objectContaining({ timeline: expect.objectContaining({ kind: 'reference-map' }) })
        );
        expect(player.currentView).toBe('main');
      });

      it('sends only the latest of the picks made before the first frame', async () => {
        const { media, player } = setupBeforeFirstFrame();

        media.videoTracks.getTrackById('main')!.selected = true;
        await settle();
        media.videoTracks.getTrackById('tactical')!.selected = true;
        await settle();

        expect(player.selectProgram).not.toHaveBeenCalled();

        media.dispatchEvent(new Event('loadeddata'));
        await settle();

        expect(player.selectProgram.mock.calls.map(([id]) => id)).toEqual(['rg2']);
        expect(player.selectView.mock.calls.map(([id]) => id)).toEqual(['tactical']);
      });

      it('holds a pick made before Playa adopts a view', async () => {
        const media = new OpenMoqMediaTracks();
        const player = load(media);

        player.programs = PROGRAMS;
        media.dispatchEvent(new Event('loadedmetadata'));
        media.videoTracks.getTrackById('main')!.selected = true;
        await settle();
        player.adoptView('booth');
        media.dispatchEvent(new Event('loadeddata'));
        await settle();

        expect(player.selectProgram.mock.calls.map(([id]) => id)).toEqual(['rg2']);
        expect(player.currentView).toBe('main');
        expect(media.videoTracks.getTrackById('main')!.selected).toBe(true);
      });

      it('drops a held pick on emptied, without a warning', async () => {
        const { media, player, warn } = setupBeforeFirstFrame();

        media.videoTracks.getTrackById('main')!.selected = true;
        await settle();
        media.dispatchEvent(new Event('emptied'));
        media.dispatchEvent(new Event('loadeddata'));
        await settle();

        expect(player.selectProgram).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
      });

      it('reads the timeline reference at loadedmetadata, so the first switch does not wait for it', async () => {
        useFakeTimers();

        const media = new OpenMoqMediaTracks();
        const player = load(media);
        const reference = createReference();
        let observed = false;

        // Playa's first read arms the observation and returns null; the reference follows on a later read.
        Object.defineProperty(player, 'mediaTimelineReference', {
          get: () => {
            if (observed) return reference;

            queueMicrotask(() => {
              observed = true;
            });
            return null;
          },
        });
        player.programs = PROGRAMS;
        player.adoptView('booth');
        media.dispatchEvent(new Event('loadedmetadata'));
        media.dispatchEvent(new Event('loadeddata'));
        media.videoTracks.getTrackById('main')!.selected = true;
        await vi.advanceTimersByTimeAsync(0);

        expect(player.selectProgram).toHaveBeenCalledOnce();
      });

      it('retries a switch while there is no timeline reference, instead of sending it without a map', async () => {
        useFakeTimers();

        const { media, player } = setupBeforeFirstFrame();
        const reference = createReference();

        Object.assign(player, { mediaTimelineReference: null });
        media.dispatchEvent(new Event('loadeddata'));
        media.videoTracks.getTrackById('main')!.selected = true;
        await vi.advanceTimersByTimeAsync(300);
        Object.assign(player, { mediaTimelineReference: reference });
        await vi.advanceTimersByTimeAsync(399);

        expect(player.selectProgram).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);

        expect(player.selectProgram).toHaveBeenCalledExactlyOnceWith(
          'rg2',
          expect.objectContaining({ timeline: expect.objectContaining({ referenceToken: reference.token }) })
        );
      });
    });

    describe('while paused', () => {
      function setupPaused() {
        useFakeTimers();

        const { media, player } = setup();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        onTestFinished(() => warn.mockRestore());
        player.pause();

        return { media, player, warn };
      }

      async function pick(media: InstanceType<typeof OpenMoqMediaTracks>, id: string): Promise<void> {
        media.videoTracks.getTrackById(id)!.selected = true;
        await vi.advanceTimersByTimeAsync(0);
      }

      function selectedTrack(media: InstanceType<typeof OpenMoqMediaTracks>): string | undefined {
        return media.videoTracks[media.videoTracks.selectedIndex]?.id;
      }

      it('holds a pick after a landed one until play, then lands it with the next segment', async () => {
        const { media, player, warn } = setupPaused();

        await pick(media, 'main');

        expect(player.currentView).toBe('main');

        await pick(media, 'tactical');
        await vi.advanceTimersByTimeAsync(10_000);

        expect(player.selectView).not.toHaveBeenCalled();
        expect(selectedTrack(media)).toBe('tactical');

        player.play();
        await vi.advanceTimersByTimeAsync(2_000);
        player.presentSegment();
        await vi.advanceTimersByTimeAsync(1_600);

        expect(player.selectView.mock.calls.map(([id]) => id)).toEqual(['tactical']);
        expect(player.currentView).toBe('tactical');
        expect(warn).not.toHaveBeenCalled();
      });

      it('holds the view step of a pick into another program until play, and lands it after a 6 s group', async () => {
        const { media, player, warn } = setupPaused();

        await pick(media, 'tactical');
        await vi.advanceTimersByTimeAsync(10_000);

        expect(player.selectProgram.mock.calls.map(([id]) => id)).toEqual(['rg2']);
        expect(player.selectView).not.toHaveBeenCalled();
        expect(selectedTrack(media)).toBe('tactical');

        player.play();
        await vi.advanceTimersByTimeAsync(6_000);
        player.presentSegment();
        await vi.advanceTimersByTimeAsync(1_600);

        expect(player.selectView.mock.calls.map(([id]) => id)).toEqual(['tactical']);
        expect(player.currentView).toBe('tactical');
        expect(warn).not.toHaveBeenCalled();
      });

      it('lands a pick held while paused when play comes during its retries', async () => {
        const { media, player, warn } = setupPaused();

        await pick(media, 'main');
        await pick(media, 'tactical');
        await vi.advanceTimersByTimeAsync(1_000);
        player.play();
        await vi.advanceTimersByTimeAsync(6_000);
        player.presentSegment();
        await vi.advanceTimersByTimeAsync(1_600);

        expect(player.currentView).toBe('tactical');
        expect(warn).not.toHaveBeenCalled();
      });

      it('ends the hold when the viewer picks again, without waiting for play', async () => {
        const { media, player, warn } = setupPaused();

        await pick(media, 'main');
        await pick(media, 'tactical');
        await vi.advanceTimersByTimeAsync(10_000);
        await pick(media, 'main');
        media.videoRenditions.selectedIndex = 0;
        await vi.advanceTimersByTimeAsync(0);

        expect(player.setQuality.mock.calls).toEqual([[0]]);
        expect(selectedTrack(media)).toBe('main');

        player.play();
        player.presentSegment();
        await vi.advanceTimersByTimeAsync(10_000);

        expect(player.selectView).not.toHaveBeenCalled();
        expect(player.currentView).toBe('main');
        expect(warn).not.toHaveBeenCalled();
      });
    });

    describe('quality across a switch', () => {
      function pinRendition(media: InstanceType<typeof OpenMoqMediaTracks>, index: number): Promise<void> {
        media.videoRenditions.selectedIndex = index;
        return settle();
      }

      function selectedRendition(media: InstanceType<typeof OpenMoqMediaTracks>): string | undefined {
        return media.videoRenditions[media.videoRenditions.selectedIndex]?.id;
      }

      function landAll(player: FakePlayer): Promise<void> {
        for (const pending of [...player.pendingSelections]) pending.land();

        return settle();
      }

      it('returns Playa to auto once a switch from a pin lands, and leaves auto alone', async () => {
        const { media, player } = setup();

        media.videoTracks.getTrackById('main')!.selected = true;
        await settle();

        expect(player.setQuality).not.toHaveBeenCalled();

        await pinRendition(media, 1);
        media.videoTracks.getTrackById('booth')!.selected = true;
        await settle();

        expect(player.setQuality.mock.calls).toEqual([[1], ['auto']]);
        expect(player.setQuality.mock.invocationCallOrder[1]).toBeGreaterThan(
          player.selectProgram.mock.invocationCallOrder[0]!
        );
        expect(player.autoQuality).toBe(true);
        expect(media.videoRenditions.selectedIndex).toBe(-1);
      });

      it('sends nothing between the two steps of a switch to another program', async () => {
        const { media, player } = setup();

        await pinRendition(media, 0);
        media.videoTracks.getTrackById('tactical')!.selected = true;
        await settle();

        expect(player.setQuality.mock.calls).toEqual([[0], ['auto']]);
        expect(player.setQuality.mock.invocationCallOrder[1]).toBeGreaterThan(
          player.selectView.mock.invocationCallOrder[0]!
        );
      });

      it('applies a rendition of the target picked during the switch once it lands', async () => {
        const { media, player } = setup();

        player.deferSelections();
        media.videoTracks.getTrackById('main')!.selected = true;
        await settle();
        await pinRendition(media, 0);

        expect(player.setQuality).not.toHaveBeenCalled();

        await landAll(player);

        expect(player.setQuality.mock.calls).toEqual([[0]]);
        expect(selectedRendition(media)).toBe(trackId('video-1080'));
      });

      it('returns to auto when the pick ends on the view a superseded switch committed', async () => {
        const { media, player } = setup();

        await pinRendition(media, 0);
        player.deferSelections();
        media.videoTracks.getTrackById('tactical')!.selected = true;
        await settle();
        player.pendingSelections[0]!.commit();
        media.videoTracks.getTrackById('main')!.selected = true;
        await settle();
        await landAll(player);

        expect(player.selectView).not.toHaveBeenCalled();
        expect(player.setQuality.mock.calls).toEqual([[0], ['auto']]);
        expect(selectedRendition(media)).toBeUndefined();
      });

      it('selects the previous pin again, without a call, when the viewer goes back before the switch commits', async () => {
        const { media, player } = setup();

        await pinRendition(media, 0);
        player.deferSelections();
        media.videoTracks.getTrackById('main')!.selected = true;
        await settle();
        media.videoTracks.getTrackById('booth')!.selected = true;
        await settle();
        await landAll(player);

        expect(player.currentView).toBe('booth');
        expect(player.setQuality.mock.calls).toEqual([[0]]);
        expect(selectedRendition(media)).toBe(trackId('video-720'));
      });
    });

    describe('when Playa refuses a switch for something else in flight', () => {
      function setupRefused() {
        useFakeTimers();

        const { media, player } = setup();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        onTestFinished(() => warn.mockRestore());

        return { media, player, warn };
      }

      it('retries when a quality switch ends, keeping the pick selected meanwhile', async () => {
        const { media, player } = setupRefused();

        player.selectProgram.mockRejectedValueOnce(new Error(BUSY));
        media.videoTracks.getTrackById('main')!.selected = true;
        await vi.advanceTimersByTimeAsync(0);

        expect(media.videoTracks.getTrackById('main')!.selected).toBe(true);

        player.switchTo(LEVELS[1]!);
        await vi.advanceTimersByTimeAsync(0);

        expect(player.selectProgram).toHaveBeenCalledTimes(2);
        expect(player.currentView).toBe('main');
        expect(media.videoTracks.getTrackById('main')!.selected).toBe(true);
      });

      it.each([
        BUSY,
        'Media timeline reference is stale or unavailable',
        'Media timeline reference changed during preparation',
        'Media timeline reference was retired during preparation',
        'MSE presentation evidence is unavailable',
      ])('retries "%s" on a timer when Playa announces no end', async (message) => {
        const { media, player, warn } = setupRefused();

        player.selectProgram.mockRejectedValueOnce(new Error(message));
        media.videoTracks.getTrackById('main')!.selected = true;
        await vi.advanceTimersByTimeAsync(99);

        expect(player.selectProgram).toHaveBeenCalledOnce();

        await vi.advanceTimersByTimeAsync(1);

        expect(player.selectProgram).toHaveBeenCalledTimes(2);
        expect(player.currentView).toBe('main');
        expect(warn).not.toHaveBeenCalled();
      });

      it('re-selects the playing view with one warning once the retries run out', async () => {
        const { media, player, warn } = setupRefused();

        player.selectProgram.mockRejectedValue(new Error(BUSY));
        media.videoTracks.getTrackById('main')!.selected = true;
        await vi.advanceTimersByTimeAsync(5_000);

        expect(player.selectProgram).toHaveBeenCalledTimes(6);
        expect(warn).toHaveBeenCalledOnce();
        expect(media.videoTracks.getTrackById('booth')!.selected).toBe(true);
      });

      it('re-selects the playing view once the 5 s budget runs out, before the retries do', async () => {
        const { media, player, warn } = setupRefused();

        player.selectProgram.mockImplementation(
          () =>
            new Promise((_, reject) => {
              setTimeout(() => reject(new Error('Media timeline reference changed during preparation')), 1_000);
            })
        );
        media.videoTracks.getTrackById('main')!.selected = true;
        await vi.advanceTimersByTimeAsync(4_699);

        expect(player.selectProgram).toHaveBeenCalledTimes(4);
        expect(warn).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);

        expect(player.selectProgram).toHaveBeenCalledTimes(4);
        expect(warn).toHaveBeenCalledOnce();
        expect(media.videoTracks.getTrackById('booth')!.selected).toBe(true);
      });

      it('gives the view step its own budget after a slow program step', async () => {
        const { media, player, warn } = setupRefused();

        player.deferSelections();
        player.selectView.mockRejectedValueOnce(new Error(BUSY));
        media.videoTracks.getTrackById('tactical')!.selected = true;
        await vi.advanceTimersByTimeAsync(4_950);
        player.pendingSelections[0]!.land();
        await vi.advanceTimersByTimeAsync(100);
        player.pendingSelections[0]!.land();
        await vi.advanceTimersByTimeAsync(0);

        expect(player.selectView).toHaveBeenCalledTimes(2);
        expect(player.currentView).toBe('tactical');
        expect(warn).not.toHaveBeenCalled();
      });

      it('stops retrying a pick the viewer replaced during the wait', async () => {
        const { media, player, warn } = setupRefused();

        player.selectProgram.mockRejectedValueOnce(new Error(BUSY));
        media.videoTracks.getTrackById('main')!.selected = true;
        await vi.advanceTimersByTimeAsync(0);

        expect(media.videoTracks.getTrackById('main')!.selected).toBe(true);

        media.videoTracks.getTrackById('tactical')!.selected = true;
        await vi.advanceTimersByTimeAsync(5_000);

        expect(player.selectProgram).toHaveBeenCalledTimes(2);
        expect(player.selectProgram.mock.calls[1]![1]?.signal?.aborted).toBe(false);
        expect(player.selectView.mock.calls.map(([id]) => id)).toEqual(['tactical']);
        expect(player.currentView).toBe('tactical');
        expect(warn).not.toHaveBeenCalled();
      });
    });
  });
});
