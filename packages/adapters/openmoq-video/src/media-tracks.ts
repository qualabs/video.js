import type { AudioTrack, Level, MediaSelectionOptions, Player, Program, View } from '@openmoq/playa';
import type {
  AudioTrackLike,
  MediaAudioTrackCapability,
  MediaVideoRenditionCapability,
  MediaVideoTrackCapability,
  VideoRenditionLike,
  VideoTrackLike,
} from '@videojs/media';
import { anyAbortSignal, onEvent } from '@videojs/utils/events';
import { noop } from '@videojs/utils/function';
import { sleep } from '@videojs/utils/time';
import type { Constructor } from '@videojs/utils/types';

type OpenMoqEngineHost = EventTarget & {
  readonly engine: Player | null;
  detach(): void;
  destroy(): void;
};

type MediaTracksHost = OpenMoqEngineHost &
  MediaVideoTrackCapability &
  MediaAudioTrackCapability &
  MediaVideoRenditionCapability;

interface VideoTrackSwitch {
  target: string;
  abort: AbortController;
  settled: Promise<void>;
  // Whether Playa adopted any selection since the first of the picks this one replaced.
  committed: boolean;
  // The rendition pinned before that first pick.
  previousPin: string | undefined;
}

interface RetrySchedule {
  delaysMs: readonly number[];
  budgetMs: number;
}

const RETRY: RetrySchedule = { delaysMs: [100, 200, 400, 800, 1_600], budgetMs: 5_000 };
// After play Playa places the switched outputs again from the next segment it emits, which can take a full group. Playa
// itself allows a group up to 10 s (`MEDIA_SELECTION_NEXT_GROUP_TIMEOUT_MS` in `@openmoq/player` at 6971b04).
const RETRY_AFTER_PLAY: RetrySchedule = {
  delaysMs: [...RETRY.delaysMs, 1_600, 1_600, 1_600, 1_600],
  budgetMs: 10_000,
};

/**
 * Mirrors each Playa view (a render group × video alternate group, across all programs) into one video track whose
 * renditions are that view's levels, and its audio tracks into `audioTracks`; selection goes to `selectProgram()` /
 * `selectView()`, `setQuality()` and `selectAudioTrack()`. Needs `MediaTracksMixin` earlier in the chain.
 *
 * PoC: render-group selection, not for merge.
 */
export function OpenMoqMediaTracksMixin<Base extends Constructor<MediaTracksHost>>(BaseClass: Base) {
  // SAFETY: `Base` extends `Constructor<MediaTracksHost>`; the mixin widens it to extend the class.
  class OpenMoqMediaTracks extends (BaseClass as Constructor<MediaTracksHost>) {
    #unsubscribes: (() => void)[] = [];
    #videoTrack: VideoTrackLike | null = null;
    // Signature of the views the video tracks were built from.
    #viewsKey = '';
    // The latest view pick, until Playa adopts it or refuses it for good. Each pick aborts the one before.
    #switch: VideoTrackSwitch | null = null;
    // Playa cannot place a switched view before its first media is presented.
    #firstFrame = false;
    // The level identity last sent to Playa, or undefined for auto.
    #requested: string | undefined;
    // The audio track id sent to Playa that it has not yet adopted or failed.
    #requestedAudio: string | undefined;

    constructor(...args: any[]) {
      super(...args);

      this.addEventListener('loadstart', this.#onLoadStart);
      this.addEventListener('loadedmetadata', this.#onLoadedMetadata);
      this.addEventListener('loadeddata', this.#onLoadedData);
      this.addEventListener('emptied', this.#reset);
      // Every error the adapter reports is fatal; a Player released by a failed load can still announce its levels.
      this.addEventListener('error', this.#reset);
      this.videoRenditions.addEventListener('change', this.#switchRendition);
      this.audioTracks.addEventListener('change', this.#switchAudioTrack);
      this.videoTracks.addEventListener('change', this.#switchVideoTrack);
    }

    detach() {
      this.#reset();

      super.detach();
    }

    destroy() {
      this.removeEventListener('loadstart', this.#onLoadStart);
      this.removeEventListener('loadedmetadata', this.#onLoadedMetadata);
      this.removeEventListener('loadeddata', this.#onLoadedData);
      this.removeEventListener('emptied', this.#reset);
      this.removeEventListener('error', this.#reset);
      this.videoRenditions.removeEventListener('change', this.#switchRendition);
      this.audioTracks.removeEventListener('change', this.#switchAudioTrack);
      this.videoTracks.removeEventListener('change', this.#switchVideoTrack);

      super.destroy();
    }

    #onLoadStart = () => {
      this.#reset();

      const { engine } = this;
      if (!engine) return;

      this.#unsubscribes = [
        engine.on('levelsloaded', ({ levels }) => this.#mirrorLevels(levels)),
        engine.on('levelsloaded', () => this.#mirrorAudioTracks(engine)),
        engine.on('qualitychange', ({ level }) => this.#onQualityChange(engine, level)),
        engine.on('audiochange', () => this.#onAudioChange(engine)),
        engine.on('programchange', () => this.#onSelectionAdopted(engine)),
        engine.on('viewchange', () => this.#onSelectionAdopted(engine)),
      ];
    };

    // Playa swaps its levels on catalog updates and selection changes without an event, so they are re-read first.
    #onQualityChange(engine: Player, level: Level) {
      this.#mirrorViews(engine);
      this.#mirrorLevels(engine.levels);
      this.#setActiveRendition(level);
    }

    // Playa's `levelsloaded` fires after the adapter's `loadedmetadata`.
    #onLoadedMetadata = () => {
      const { engine } = this;
      if (!engine) return;

      // Playa starts observing the reference on its first read, so the first switch does not wait for it.
      void engine.mediaTimelineReference;

      this.#mirrorViews(engine);
      this.#mirrorLevels(engine.levels);
      this.#mirrorAudioTracks(engine);
    };

    // Programs and views carry no list event, so they are re-read on every adoption.
    #onSelectionAdopted(engine: Player) {
      if (this.#switch) this.#switch.committed = true;

      this.#mirrorViews(engine);
      this.#mirrorLevels(engine.levels);
      this.#mirrorAudioTracks(engine);
    }

    // One track per view. A change in the views rebuilds every track; otherwise only `selected` is re-marked.
    #mirrorViews(engine: Player) {
      const entries = listViews(engine.programs);
      if (!entries.length) return;

      const key = JSON.stringify(entries.map(({ view, label }) => [view.id, label, view.levels.map(levelIdentity)]));
      const wanted = this.#switch?.target ?? engine.currentView;
      const selectedId = entries.find(({ view }) => view.id === wanted)?.view.id ?? entries[0]!.view.id;

      if (key !== this.#viewsKey) {
        this.#removeVideoTracks();
        this.#videoTrack = null;
        this.#viewsKey = key;

        for (const [index, { view, label }] of entries.entries()) {
          const videoTrack = this.addVideoTrack(index === 0 ? 'main' : 'alternative', label);

          videoTrack.id = view.id;

          // Selected before renditions are added, or `addrendition` does not fire.
          if (view.id === selectedId) {
            videoTrack.selected = true;
            this.#videoTrack = videoTrack;
          }

          for (const level of view.levels) addRendition(videoTrack, level);
        }

        return;
      }

      const videoTrack = this.videoTracks.getTrackById(selectedId);

      if (videoTrack && !videoTrack.selected) {
        this.#videoTrack = videoTrack;
        videoTrack.selected = true;
      }
    }

    #switchVideoTrack = () => {
      const { engine } = this;
      const videoTrack = this.videoTracks[this.videoTracks.selectedIndex];
      if (!engine || !videoTrack?.id) return;

      this.#videoTrack = videoTrack;

      const target = videoTrack.id;
      const previous = this.#switch;
      if (target === (previous?.target ?? engine.currentView)) return;

      // Playa refuses a selection while another runs, so the previous pick is cancelled and this one waits for it.
      previous?.abort.abort();

      const previousPin = previous ? previous.previousPin : this.#requested;

      // A pin belongs to the previous view's ladder, so the new view starts on auto.
      this.#requested = undefined;
      this.videoRenditions.selectedIndex = -1;

      const videoSwitch: VideoTrackSwitch = {
        target,
        abort: new AbortController(),
        settled: (previous?.settled ?? Promise.resolve()).then(() => this.#runSwitch(engine, videoSwitch)),
        committed: previous?.committed ?? false,
        previousPin,
      };

      this.#switch = videoSwitch;
    };

    // Decided against where Playa is once the previous pick settles, which may be the target already.
    async #runSwitch(engine: Player, videoSwitch: VideoTrackSwitch) {
      const { signal } = videoSwitch.abort;

      try {
        if (!this.#firstFrame) await onEvent(this, 'loadeddata', { signal });

        await selectView(engine, videoSwitch.target, signal);
      } catch (cause) {
        if (videoSwitch !== this.#switch) return;

        if (__DEV__) console.warn('[openmoq-video] Failed to switch the video track.', cause);
      }

      if (videoSwitch !== this.#switch) return;

      this.#switch = null;
      this.#settleQuality(engine, videoSwitch);
    }

    // Playa keeps a pin onto the start rung of the view it switches to, so a switch that changed the selection goes to
    // the rendition picked during it, else auto. One that changed nothing keeps the previous pin, which Playa never left.
    #settleQuality(engine: Player, { committed, previousPin }: VideoTrackSwitch) {
      const picked = this.#requested;
      const appliesPick = !!picked && engine.levels.some((level) => levelIdentity(level) === picked);
      const playing = committed ? undefined : previousPin;

      this.#requested = playing;
      this.#mirrorViews(engine);

      // Before re-reading the levels, or the cleared pin goes to auto.
      if (!appliesPick) {
        this.videoRenditions.selectedIndex = [...this.videoRenditions].findIndex(({ id }) => id === playing);
      }

      this.#mirrorLevels(engine.levels);

      if (appliesPick) this.#switchRendition();
      else if (committed && !engine.autoQuality) engine.setQuality('auto').catch(noop);
    }

    // The list keeps only insertion order, so renditions are re-added from the first mismatch on, keeping `selected` by
    // identity.
    #mirrorLevels(levels: readonly Level[]) {
      if (!this.#videoTrack && !levels.length) return;

      // While a view switch is pending, Playa's levels are still the previous view's.
      if (this.#switch && this.#switch.target !== this.engine?.currentView) return;

      const videoTrack = (this.#videoTrack ??= this.#addMainTrack());
      const renditions = [...this.videoRenditions];

      const changedAt = renditions.findIndex((rendition, index) => !matchesLevel(rendition, levels[index]));
      const kept = changedAt === -1 ? renditions.length : changedAt;

      for (const rendition of renditions.slice(kept)) videoTrack.removeRendition(rendition);

      for (const level of levels.slice(kept)) {
        const previous = renditions.find((rendition) => rendition.id === levelIdentity(level));
        const rendition = addRendition(videoTrack, level);

        rendition.selected = previous?.selected ?? false;
      }

      // The pick was removed, which fires no `change`, or removed while the levels were empty. The list is on auto while
      // Playa is still pinned, so the switch is sent now.
      if (levels.length && this.videoRenditions.selectedIndex === -1 && this.#requested) this.#switchRendition();

      this.#seedActiveRendition();
    }

    #addMainTrack(): VideoTrackLike {
      const videoTrack = this.addVideoTrack('main');

      // Selected before renditions are added, or `addrendition` does not fire.
      videoTrack.selected = true;

      return videoTrack;
    }

    #onLoadedData = () => {
      this.#firstFrame = true;
      this.#seedActiveRendition();
    };

    // Playa adopts its first level without an event, so it is read back at the first frame.
    #seedActiveRendition = () => {
      const { engine } = this;

      this.#setActiveRendition(engine?.levels[engine.currentLevel]);
    };

    #switchRendition = () => {
      const { engine } = this;
      if (!engine?.levels.length) return;

      const requested = this.videoRenditions[this.videoRenditions.selectedIndex]?.id;
      if (requested === this.#requested) return;

      // Playa's levels are the previous view's until the switch settles, which applies the pick.
      if (this.#switch) {
        this.#requested = requested;
        return;
      }

      // Playa renumbers its levels without an event, so the index is looked up now.
      const quality = requested ? engine.levels.findIndex((level) => levelIdentity(level) === requested) : 'auto';

      // Restored before re-reading, or the previous pin goes to auto.
      if (quality === -1) {
        this.#restoreSelection(engine, this.#requested);
        this.#mirrorLevels(engine.levels);
        return;
      }

      const previous = this.#requested;

      this.#requested = requested;

      engine.setQuality(quality).catch((cause) => {
        if (__DEV__) console.warn('[openmoq-video] Failed to switch the video rendition.', cause);

        if (engine === this.engine && requested === this.#requested) this.#restoreSelection(engine, previous);
      });
    };

    // After a failed switch Playa stays on the playing level with ABR off. The previous pick is re-selected, or auto when
    // it is gone.
    #restoreSelection(engine: Player, previous: string | undefined) {
      const renditions = [...this.videoRenditions];
      const index =
        previous && engine.levels.some((level) => levelIdentity(level) === previous)
          ? renditions.findIndex((rendition) => rendition.id === previous)
          : -1;

      // `selectedIndex` also clears the rejected pick; `rendition.selected` would not.
      this.#requested = renditions[index]?.id;
      this.videoRenditions.selectedIndex = index;

      if (index === -1) engine.setQuality('auto').catch(noop);
    }

    #setActiveRendition(level: Level | undefined) {
      const identity = level && levelIdentity(level);

      for (const rendition of this.videoRenditions) {
        rendition.active = rendition.id === identity;
      }
    }

    // Playa swaps its audio tracks on catalog updates and selection changes without an event, so they are re-read first.
    #onAudioChange(engine: Player) {
      // The reference follows the adopted audio, which Playa observes only from a read made after the adoption.
      void engine.mediaTimelineReference;

      this.#requestedAudio = undefined;
      this.#mirrorAudioTracks(engine);
    }

    #mirrorAudioTracks(engine: Player) {
      const tracks = engine.audioTracks;
      const audioTracks = [...this.audioTracks];
      const unchanged =
        audioTracks.length === tracks.length &&
        audioTracks.every((audioTrack, index) => matchesAudioTrack(audioTrack, tracks[index]));

      if (!unchanged) {
        this.#removeAudioTracks();

        for (const track of tracks) {
          const audioTrack = this.addAudioTrack('main', track.label, track.language ?? '');

          audioTrack.id = track.id;
        }
      }

      this.#markEnabledAudioTrack(engine);
    }

    #markEnabledAudioTrack(engine: Player) {
      const id = this.#currentAudioTrackId(engine);

      for (const audioTrack of this.audioTracks) {
        audioTrack.enabled = id !== undefined && audioTrack.id === id;
      }
    }

    // Playa's `currentAudioTrack` is -1 until its first `audiochange`.
    #currentAudioTrackId(engine: Player): string | undefined {
      return this.#requestedAudio ?? engine.audioTracks[engine.currentAudioTrack]?.id;
    }

    #switchAudioTrack = () => {
      const { engine } = this;
      if (!engine) return;

      const current = this.#currentAudioTrackId(engine);
      // `enabled` is not exclusive, so a newly enabled track wins. With none, the marks are restored: Playa cannot mute
      // audio by track or select a track without an id.
      const picked = [...this.audioTracks].find(
        (audioTrack) => audioTrack.enabled && audioTrack.id && audioTrack.id !== current
      );
      const requested = picked?.id;

      if (!requested) {
        this.#markEnabledAudioTrack(engine);
        return;
      }

      // Playa swaps its audio tracks without an event, so a pick it no longer has is re-read away.
      if (!engine.audioTracks.some((track) => track.id === requested)) {
        this.#mirrorAudioTracks(engine);
        return;
      }

      this.#requestedAudio = requested;
      this.#markEnabledAudioTrack(engine);

      // Playa rejects a track outside the current track's MSF alternate group.
      engine.selectAudioTrack(requested).catch((cause) => {
        if (__DEV__) console.warn('[openmoq-video] Failed to switch the audio track.', cause);

        if (engine === this.engine && requested === this.#requestedAudio) this.#restoreAudioTrack(engine);
      });
    };

    // After a failed switch Playa stays on the playing track.
    #restoreAudioTrack(engine: Player) {
      this.#requestedAudio = undefined;
      this.#markEnabledAudioTrack(engine);
    }

    #reset = () => {
      for (const unsubscribe of this.#unsubscribes) unsubscribe();

      this.#unsubscribes = [];
      this.#videoTrack = null;
      this.#viewsKey = '';
      this.#switch?.abort.abort();
      this.#switch = null;
      this.#firstFrame = false;
      this.#requested = undefined;
      this.#requestedAudio = undefined;
      this.#removeVideoTracks();
      this.#removeAudioTracks();
    };

    // `removeVideoTrack` fires only `removetrack`, so the renditions are removed first.
    #removeVideoTracks() {
      for (const videoTrack of this.videoTracks) {
        for (const rendition of [...this.videoRenditions]) videoTrack.removeRendition(rendition);

        this.removeVideoTrack(videoTrack);
      }
    }

    #removeAudioTracks() {
      for (const audioTrack of [...this.audioTracks]) this.removeAudioTrack(audioTrack);
    }
  }

  // SAFETY: the subclass keeps every member of `Base` and only adds private state.
  return OpenMoqMediaTracks as unknown as Base;
}

interface ViewEntry {
  program: Program;
  view: View;
  label: string;
}

// Every view of every program, labelled from the catalog track label, else a levels summary when no other view has the
// same one, else a number. A catalog label repeated across programs gets the program's label.
function listViews(programs: readonly Program[]): ViewEntry[] {
  const entries = programs.flatMap((program) =>
    program.views.map((view) => ({ program, view, catalog: catalogLabel(view), summary: levelsSummary(view.levels) }))
  );

  return entries.map(({ program, view, catalog, summary }, index) => {
    const others = entries.filter((other) => other.view !== view);
    let label = `Video ${index + 1}`;

    if (catalog) {
      const repeated = others.some((other) => other.catalog === catalog && other.program !== program);

      label = repeated ? `${catalog} (${program.label})` : catalog;
    } else if (summary && !others.some((other) => !other.catalog && other.summary === summary)) {
      label = summary;
    }

    return { program, view, label };
  });
}

// Playa falls back to `View <altGroup>` or the track name when the catalog has no label.
function catalogLabel(view: View): string | undefined {
  const fallback =
    view.label === `View ${view.altGroup}` || view.levels.some((level) => level.trackName === view.label);

  return fallback ? undefined : view.label;
}

function levelsSummary(levels: readonly Level[]): string {
  return [...new Set(levels.map((level) => level.label))].join(' / ');
}

// Playa rejects a view of another program, so the program is adopted first, then the view if Playa picked another. Each
// step gets its own retries, as Playa may take up to 10 s to commit one.
async function selectView(engine: Player, id: string, signal: AbortSignal) {
  const program = engine.programs.find((candidate) => candidate.views.some((view) => view.id === id));
  if (!program) throw new RangeError(`Unknown view ${id}`);

  if (program.id !== engine.currentProgram) {
    await selectHeldWhilePaused(engine, signal, () =>
      engine.selectProgram(program.id, { ...sameClockMap(engine, true, signal), signal })
    );
  }

  if (engine.currentView !== id) {
    await selectHeldWhilePaused(engine, signal, () =>
      engine.selectView(id, { ...sameClockMap(engine, false, signal), signal })
    );
  }
}

// Each commit drops the placement of the switched outputs until a new segment, which Playa discards while paused. So a
// step refused while paused is held until play, as before the first frame, then retried until the next group arrives;
// also when play came during the retries.
async function selectHeldWhilePaused(engine: Player, signal: AbortSignal, select: () => Promise<void>) {
  let schedule = RETRY;

  while (true) {
    const startedPaused = isPaused(engine);

    try {
      return await selectWithRetry(engine, signal, select, schedule);
    } catch (cause) {
      if (signal.aborted || !isTransientRefusal(cause) || !(startedPaused || isPaused(engine))) throw cause;
    }

    if (isPaused(engine)) await untilPlay(engine, signal);

    schedule = RETRY_AFTER_PLAY;
  }
}

// Retries what Playa refuses only while something else settles: an operation in flight, including the undo of a
// cancelled retype, which ends without an event, or a timeline reference that moved during preparation.
async function selectWithRetry(
  engine: Player,
  signal: AbortSignal,
  select: () => Promise<void>,
  { delaysMs, budgetMs }: RetrySchedule
) {
  const deadline = performance.now() + budgetMs;

  for (const delay of delaysMs) {
    try {
      return await select();
    } catch (cause) {
      if (signal.aborted || !isTransientRefusal(cause) || performance.now() + delay > deadline) throw cause;
    }

    await wakeAfter(engine, delay, signal);
  }

  return select();
}

// Playa refuses a selection with a plain `Error` and no code (`packages/player/src/player.ts` at fcab895: busy at 7039,
// the reference at 7086, 7174, 7534 and 7541, and placement evidence the next segment brings at 7155).
const TRANSIENT_REFUSAL =
  /media selection is busy|timeline reference (?:is stale or unavailable|changed during preparation|was retired during preparation)|MSE presentation evidence is unavailable/;

function isTransientRefusal(cause: unknown): boolean {
  return cause instanceof Error && TRANSIENT_REFUSAL.test(cause.message);
}

// A quality switch or a seek ends with one of these events, so the wait ends early on them.
async function wakeAfter(engine: Player, delay: number, signal: AbortSignal) {
  const wake = new AbortController();
  const unsubscribes = (['qualitychange', 'qualitychangefailed', 'seeked'] as const).map((event) =>
    engine.on(event, () => wake.abort())
  );

  try {
    await sleep(delay, anyAbortSignal([signal, wake.signal]));
  } catch {
    signal.throwIfAborted();
  } finally {
    for (const unsubscribe of unsubscribes) unsubscribe();
  }
}

function isPaused(engine: Player): boolean {
  return engine.state === 'paused';
}

function untilPlay(engine: Player, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      unsubscribe();
      reject(signal.reason);
    };
    const unsubscribe = engine.on('play', () => {
      signal.removeEventListener('abort', onAbort);
      unsubscribe();
      resolve();
    });

    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// Playa refuses a switch to another alternate set without a map from the target's media time to the playing reference
// (MSF does not align render groups), and only the caller can give one. The map assumes every track of the broadcast
// shares one media clock, as the node-publisher fixtures do. A view switch keeps the audio, and Playa refuses a map for
// an unchanged output.
function sameClockMap(engine: Player, withAudio: boolean, signal: AbortSignal): MediaSelectionOptions {
  signal.throwIfAborted();

  const reference = engine.mediaTimelineReference;
  if (!reference) throw new Error('Media timeline reference is stale or unavailable');

  const anchor = { sourceTimeUs: reference.observedSourceTimeUs, referenceTimeUs: reference.observedSourceTimeUs };

  return {
    timeline: {
      kind: 'reference-map',
      referenceToken: reference.token,
      video: anchor,
      ...(withAudio && engine.audioTracks.length ? { audio: anchor } : {}),
    },
  };
}

function levelIdentity(level: Level): string {
  return level.id ?? level.trackName;
}

// Playa reports a missing size or bitrate as 0.
function toRendition(level: Level) {
  return {
    id: levelIdentity(level),
    width: level.width || undefined,
    height: level.height || undefined,
    codec: level.codec,
    bitrate: level.bitrate || undefined,
  };
}

function matchesLevel(rendition: VideoRenditionLike, level: Level | undefined): boolean {
  if (!level) return false;

  const { id, width, height, codec, bitrate } = toRendition(level);

  return (
    rendition.id === id &&
    rendition.width === width &&
    rendition.height === height &&
    rendition.codec === codec &&
    rendition.bitrate === bitrate
  );
}

function addRendition(videoTrack: VideoTrackLike, level: Level): VideoRenditionLike {
  const { id, width, height, codec, bitrate } = toRendition(level);
  const rendition = videoTrack.addRendition('', width, height, codec, bitrate);

  rendition.id = id;

  return rendition;
}

function matchesAudioTrack(audioTrack: AudioTrackLike, track: AudioTrack | undefined): boolean {
  if (!track) return false;

  return (
    audioTrack.id === track.id && audioTrack.label === track.label && audioTrack.language === (track.language ?? '')
  );
}
