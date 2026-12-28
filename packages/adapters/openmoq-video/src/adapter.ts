import {
  type Level,
  Player,
  PlayerErrorCode,
  type PlayerErrorCodeValue,
  type PlayerOptions,
  type PlayerState,
} from '@openmoq/playa';
import {
  MediaError,
  MediaReadyState,
  type MediaReadyStateValue,
  type MediaStreamType,
  MediaStreamTypes,
  NO_TIME_RANGES_YET,
  type TimeRangeLike,
  type Video,
} from '@videojs/media';
import { createTimeRange } from '@videojs/media/dom';
import { MediaTracksMixin } from '@videojs/media/media-tracks';
import { abortable } from '@videojs/utils/events';
import { createPublicPromise, noop, type PublicPromise } from '@videojs/utils/function';
import { isBoolean, isUndefined } from '@videojs/utils/predicate';

import { OpenMoqMediaTracksMixin } from './media-tracks';

const playaErrorCodeToMediaErrorCode: Record<number, number> = {
  [PlayerErrorCode.CONTROL_STREAM_LOST]: MediaError.MEDIA_ERR_NETWORK,
  [PlayerErrorCode.DATA_STREAM_RESET]: MediaError.MEDIA_ERR_NETWORK,
  [PlayerErrorCode.DATAGRAM_DECODE_ERROR]: MediaError.MEDIA_ERR_NETWORK,
  [PlayerErrorCode.CONNECTION_LOST]: MediaError.MEDIA_ERR_NETWORK,
  [PlayerErrorCode.REQUEST_UPDATE_FAILED]: MediaError.MEDIA_ERR_NETWORK,
  [PlayerErrorCode.MEDIA_STARVED]: MediaError.MEDIA_ERR_NETWORK,
  [PlayerErrorCode.REQUEST_FAILED]: MediaError.MEDIA_ERR_NETWORK,
  [PlayerErrorCode.VIDEO_DECODE_ERROR]: MediaError.MEDIA_ERR_DECODE,
  [PlayerErrorCode.AUDIO_DECODE_ERROR]: MediaError.MEDIA_ERR_DECODE,
  [PlayerErrorCode.MEDIA_ELEMENT_WEDGED]: MediaError.MEDIA_ERR_DECODE,
  [PlayerErrorCode.MEDIA_GAP_UNRECOVERABLE]: MediaError.MEDIA_ERR_DECODE,
  [PlayerErrorCode.CODEC_UNSUPPORTED]: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED,
  [PlayerErrorCode.CATALOG_PARSE_ERROR]: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED,
  [PlayerErrorCode.CATALOG_DELTA_ERROR]: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED,
  [PlayerErrorCode.CMAF_INIT_INVALID]: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED,
  [PlayerErrorCode.CMAF_INIT_TIMEOUT]: MediaError.MEDIA_ERR_DECODE,
  [PlayerErrorCode.CATALOG_WAIT_TIMEOUT]: MediaError.MEDIA_ERR_NETWORK,
  [PlayerErrorCode.CATALOG_LOAD_FAILED]: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED,
  [PlayerErrorCode.SEEK_FAILED]: MediaError.MEDIA_ERR_NETWORK,
  [PlayerErrorCode.LOAD_FAILED]: MediaError.MEDIA_ERR_NETWORK,
  [PlayerErrorCode.SUBSCRIPTION_REFUSED]: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED,
  [PlayerErrorCode.ALL_TRACKS_REFUSED]: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED,
  [PlayerErrorCode.SELECTION_FAILED]: MediaError.MEDIA_ERR_CUSTOM,
} satisfies Record<PlayerErrorCodeValue, number>;

const NO_SUPPORTED_SOURCES = 'The element has no supported sources.';

const RECONNECT_DEFAULTS: Required<OpenMoqReconnectOptions> = {
  attempts: 6,
  delaysMs: [1_000, 2_000, 4_000, 8_000, 8_000, 8_000],
  attemptTimeoutMs: 15_000,
};
const RECONNECT_JITTER = 0.2;
const RECONNECT_BUDGET_RESET_MS = 30_000;
const MAX_RECONNECT_INCIDENTS = 5;
const RECONNECT_INCIDENT_WINDOW_MS = 600_000;

// Fatal errors a new session can recover from once the stream has played. Playa never opens a new session itself.
const reconnectTriggers = new Set<number>([
  PlayerErrorCode.CONNECTION_LOST,
  PlayerErrorCode.CONTROL_STREAM_LOST,
  PlayerErrorCode.MEDIA_STARVED,
  PlayerErrorCode.MEDIA_ELEMENT_WEDGED,
  PlayerErrorCode.MEDIA_GAP_UNRECOVERABLE,
  PlayerErrorCode.VIDEO_DECODE_ERROR,
  PlayerErrorCode.AUDIO_DECODE_ERROR,
  PlayerErrorCode.SEEK_FAILED,
]);

// During an attempt these, like the triggers, fail only that attempt: the relay or the publisher is not back yet. Any
// other fatal error ends the retries.
const reconnectRefusals = new Set<number>([
  PlayerErrorCode.SUBSCRIPTION_REFUSED,
  PlayerErrorCode.ALL_TRACKS_REFUSED,
  PlayerErrorCode.CATALOG_LOAD_FAILED,
  PlayerErrorCode.LOAD_FAILED,
  PlayerErrorCode.CMAF_INIT_TIMEOUT,
]);

/**
 * Connection fields for one broadcast, passed to the Playa `Player` as-is.
 *
 * @internal
 */
export type OpenMoqSource = Pick<PlayerOptions, 'url' | 'namespace' | 'catalogTrackName' | 'certHash' | 'draftVersion'>;

type CatalogVideoTrack = Player['videoGroups'][number]['tracks'][number];

interface LiveEdgeAnchor {
  currentTime: number;
  wallTime: number;
}

// LOC play time runs through stalls, so a LOC stall holds `currentTime` and ends on the next drawn frame instead.
interface Stall {
  currentTime: number;
  onCanvas: boolean;
  renderedAtUs: number | undefined;
}

/**
 * How a live stream reconnects after a fatal error. By default 6 attempts, after waits of 1, 2, 4, 8, 8 and 8 s, each
 * failing after 15 s. Each wait gets ±20% jitter, and an attempt with no wait of its own takes the last one.
 *
 * @internal
 */
export interface OpenMoqReconnectOptions {
  attempts?: number;
  delaysMs?: number[];
  attemptTimeoutMs?: number;
}

/** @internal */
export interface OpenMoqAdapterProps {
  src: string;
  source: OpenMoqSource | null;
  reconnect: boolean | OpenMoqReconnectOptions;
}

interface ReconnectFailure {
  playaErrorCode?: number;
  message?: string;
  cause?: unknown;
  timedOut?: boolean;
}

interface Reconnecting {
  error: MediaError;
  timer: ReturnType<typeof setTimeout> | undefined;
  load: Promise<void>;
  loaded: boolean;
  lastFailure: ReconnectFailure | undefined;
  reconnected: PublicPromise<void>;
}

class OpenMoqAdapterCore extends EventTarget implements Partial<Video> {
  static readonly defaultProps: OpenMoqAdapterProps = {
    src: '',
    source: null,
    reconnect: false,
  };

  /** Engine this media plays through, reported to analytics such as Mux Data. */
  static readonly engineName: string = 'openmoq-playa';

  #video: HTMLVideoElement | null = null;
  #canvas: HTMLCanvasElement | null = null;
  #player: Player | null = null;
  #unsubscribes: (() => void)[] = [];
  #source: OpenMoqSource | null = OpenMoqAdapterCore.defaultProps.source;
  #readyState: MediaReadyStateValue = MediaReadyState.HAVE_NOTHING;
  #playerState: PlayerState | null = null;
  #paused = true;
  #error: MediaError | null = null;
  #failedBeforeMetadata = false;
  #volume = 1;
  #muted = false;
  #catalogTrack: CatalogVideoTrack | undefined;
  #liveEdgeAnchor: LiveEdgeAnchor | null = null;
  #stall: Stall | null = null;
  #seeking = false;
  #seekAnnouncements = 0;
  #seekableEnd = Number.NaN;
  #dvr = false;
  #hasSeeked = false;
  #resumingInPlace = false;
  #liveOnPlay = false;
  #liveProgressInterval: ReturnType<typeof setInterval> | null = null;
  // Aborted on every load, detach and pause, so a pending `play()` rejects as on a media element.
  #playAbort = new AbortController();
  // Guards async player creation across source changes and attach/detach cycles.
  #generation = 0;
  #loading: Promise<void> = Promise.resolve();
  #teardown: Promise<void> = Promise.resolve();
  #reconnect: boolean | OpenMoqReconnectOptions = OpenMoqAdapterCore.defaultProps.reconnect;
  #reconnecting: Reconnecting | null = null;
  #reconnectAttempts = 0;
  #reconnectedAt = Number.NEGATIVE_INFINITY;
  #reconnectedFrom: MediaError | null = null;
  #reconnectIncidents: number[] = [];

  /** The Playa `Player` for the current source (null until one is created, and once its load fails). */
  get engine(): Player | null {
    return this.#player;
  }

  get target(): HTMLVideoElement | null {
    return this.#video;
  }

  /** Bind the `<video>`; each load also takes the `<canvas>` beside it, which Playa needs only for LOC video. */
  attach(target: HTMLVideoElement | null): void {
    if (!target) {
      this.detach();
      return;
    }

    if (this.#video === target) return;

    if (this.#video) this.detach();

    this.#video = target;
    this.#reload();
  }

  detach(): void {
    if (!this.#video) return;

    this.#generation++;
    this.#stopReconnecting();
    this.#abortPlay();
    this.#release();
    this.#paused = true;
    this.#error = null;
    this.#failedBeforeMetadata = false;
    this.#video = null;
    this.#canvas = null;
  }

  destroy(): void {
    this.detach();
  }

  get src(): string {
    return this.#source?.url ?? '';
  }
  /**
   * Relay URL. It only replaces the URL of the current `source`; with no `source` there is no namespace, so nothing
   * loads.
   */
  set src(value: string) {
    if (__DEV__ && value && !this.#source?.namespace)
      console.warn('[openmoq-video] `src` only sets the relay URL; set `source` with a `namespace` to load a stream.');

    this.source = value ? { namespace: '', ...this.#source, url: value } : null;
  }

  get currentSrc(): string {
    return this.#player || this.#error || this.#reconnecting ? this.src : '';
  }

  get source(): OpenMoqSource | null {
    return this.#source;
  }
  /** A source equal field by field to the current one keeps the stream; `load()` reconnects it. */
  set source(value: OpenMoqSource | null) {
    const same = isSameSource(this.#source, value);

    this.#source = value;

    if (same) return;

    this.#reload();
    this.dispatchEvent(new Event('sourcechange'));
  }

  get reconnect(): boolean | OpenMoqReconnectOptions {
    return this.#reconnect;
  }
  /**
   * Off by default. When on, a fatal connection or media error on a live stream that has loaded its metadata builds new
   * Players on a backoff instead of failing; the error is reported once the attempts run out. A change never reloads,
   * and turning it off during an outage reports the error at once.
   */
  set reconnect(value: boolean | OpenMoqReconnectOptions) {
    this.#reconnect = value;

    if (!value && this.#reconnecting) this.#giveUp();
  }

  get readyState(): MediaReadyStateValue {
    return this.#readyState;
  }

  load(): void {
    this.#reload();
  }

  /** Unchanged by a fatal error, as on a media element. */
  get paused(): boolean {
    return this.#paused;
  }

  get ended(): boolean {
    return this.#playerState === 'ended';
  }

  get seeking(): boolean {
    return this.#seeking;
  }

  get streamType(): MediaStreamType {
    if (this.#readyState < MediaReadyState.HAVE_METADATA) return MediaStreamTypes.UNKNOWN;

    return this.#catalogTrack?.isLive === false ? MediaStreamTypes.ON_DEMAND : MediaStreamTypes.LIVE;
  }

  // Live is a sliding window until Playa has a media timeline to seek in.
  get targetLiveWindow(): number {
    if (this.streamType !== MediaStreamTypes.LIVE) return Number.NaN;

    return this.#dvr ? Number.POSITIVE_INFINITY : 0;
  }

  // With a media timeline, the live edge is its newest entry. Without one Playa exposes no live edge, so it is
  // estimated: it starts at the newest group and then runs on wall time from `playing`. A pause leaves the playhead
  // behind it, and so does a CMAF stall (LOC play time runs through stalls).
  get liveEdgeStart(): number {
    if (this.streamType !== MediaStreamTypes.LIVE || this.ended) return Number.NaN;

    const duration = this.#player?.duration;
    if (this.#dvr && !isUndefined(duration)) return duration / 1000;

    const anchor = this.#liveEdgeAnchor;
    if (!anchor) return this.currentTime;

    return anchor.currentTime + (performance.now() - anchor.wallTime) / 1000;
  }

  // Playa's media timeline, or without one the live edge alone, which Playa can only jump to. The end moves only with
  // `progress`, so a seek to the end the store last read is still a seek to live.
  get seekable(): TimeRangeLike {
    const end = this.#seekableEnd;
    if (Number.isNaN(end)) return NO_TIME_RANGES_YET;

    const start = this.#player?.seekableStart;

    return createTimeRange(this.#dvr && !isUndefined(start) ? Math.min(start / 1000, end) : end, end);
  }

  // LOC frames go to the canvas, which has no buffer to report. The video's buffer is moved onto Playa's time.
  get buffered(): TimeRangeLike {
    const video = this.#video;
    if (!video || this.#player?.activeMediaType !== 'video') return NO_TIME_RANGES_YET;

    return shiftTimeRanges(video.buffered, this.currentTime - video.currentTime);
  }

  get error(): MediaError | null {
    return this.#error;
  }

  async play(): Promise<void> {
    const { signal } = this.#playAbort;

    if (this.#reconnecting) return this.#playWhileReconnecting(this.#reconnecting, signal);

    await abortable(this.#loading, signal);
    signal.throwIfAborted();

    if (this.#error) return this.#playAfterError(this.#error, signal);

    const player = this.#player;
    if (player?.state !== 'loading' && player?.state !== 'paused') return;

    const liveOnPlay = this.#liveOnPlay;

    this.#liveOnPlay = false;

    if (player.state === 'paused' && this.#dvr && !this.#hasSeeked && !liveOnPlay) this.#resumeInPlace(player);

    player.play();
  }

  pause(): void {
    this.#abortPlay('The play() request was interrupted by a call to pause().');

    // Playa throws when pausing from any state but `playing`.
    if (this.#player?.state === 'playing') {
      this.#player.pause();
    } else if (!this.#paused) {
      this.#paused = true;
      this.dispatchEvent(new Event('timeupdate'));
      this.dispatchEvent(new Event('pause'));
    }

    if (this.#player && this.#reconnecting?.loaded && this.#readyState >= MediaReadyState.HAVE_METADATA)
      this.#reconnectPaused(this.#player);
  }

  get volume(): number {
    return this.#volume;
  }
  // Throws as `HTMLMediaElement` does; Playa would clamp the level, and its `<video>` throws on a non-finite one.
  set volume(value: number) {
    if (!Number.isFinite(value)) throw new TypeError('The provided volume is non-finite.');

    if (value < 0 || value > 1) {
      throw new DOMException(`The volume provided (${value}) is outside the range [0, 1].`, 'IndexSizeError');
    }

    if (this.#volume === value) return;

    this.#volume = value;

    if (this.#player) {
      this.#player.setVolume(value);
    } else {
      this.dispatchEvent(new Event('volumechange'));
    }
  }

  get muted(): boolean {
    return this.#muted;
  }
  set muted(value: boolean) {
    if (this.#muted === value) return;

    this.#muted = value;

    const player = this.#player;

    if (!player) {
      this.dispatchEvent(new Event('volumechange'));
    } else if (value) {
      player.mute();
    } else {
      // Playa activates LOC audio inside `unmute()`, which must run within the user gesture.
      player.unmute().then(
        () => this.#syncMuted(player),
        (cause) => {
          if (__DEV__ && player === this.#player)
            console.warn('[openmoq-video] Failed to start audio on unmute.', cause);

          this.#syncMuted(player);
        }
      );
    }
  }

  // CMAF: <video>.currentTime, placed on the catalog's media timeline when it has one; LOC: elapsed playback time, held through a stall.
  get currentTime(): number {
    const stall = this.#stall;
    const time = stall?.onCanvas ? stall.currentTime : this.#player?.currentTime;

    return (time ?? 0) / 1000;
  }
  // A seek to the end of `seekable` goes back to live; with a media timeline any other seeks within it, clamped to its
  // start, so a seek in an empty one is a seek to live. One that does not move settles where it is, and is still
  // announced so callers awaiting `seeked` resume. Playa jumps to live only while playing, so a seek to live while
  // paused that settles takes effect on play.
  set currentTime(value: number) {
    const player = this.#player;

    this.#liveOnPlay = false;

    const target = this.#dvr ? Math.max(value, this.seekable.start(0)) : value;

    if (player && this.#dvr && target < this.#seekableEnd) {
      this.#seek(player, target * 1000);
      return;
    }

    if (player && target >= this.#seekableEnd) {
      if (this.#goLive(player)) return;

      this.#liveOnPlay = this.paused;
    }

    this.#settleInPlace();
  }

  get duration(): number {
    if (this.streamType === MediaStreamTypes.LIVE) return Number.POSITIVE_INFINITY;

    return (this.#catalogTrack?.trackDuration ?? Number.NaN) / 1000;
  }

  #reload(): void {
    const generation = ++this.#generation;

    this.#stopReconnecting();
    this.#reconnectAttempts = 0;
    this.#reconnectedAt = Number.NEGATIVE_INFINITY;
    this.#reconnectedFrom = null;
    this.#reconnectIncidents = [];
    this.#abortPlay();
    this.#paused = true;
    this.#loading = this.#rebuild(generation).catch((cause) => {
      // A load the adapter has already failed and released may still reject.
      if (generation !== this.#generation || (this.#error && !this.#player)) return;

      if (__DEV__) console.warn('[openmoq-video] Failed to load the source.', cause);

      const error = new MediaError(undefined, MediaError.MEDIA_ERR_NETWORK, true);

      error.data = { cause };
      this.#failLoad(error);
    });
  }

  async #rebuild(generation: number): Promise<void> {
    // A failed load has already released its Player, but its error is cleared only on `emptied`.
    const replaced = !!this.#player || !!this.#error;

    this.#release();
    this.#error = null;
    this.#failedBeforeMetadata = false;

    if (replaced) this.dispatchEvent(new Event('emptied'));

    // Players borrow the same `<video>`, and a destroyed one still clears its `src` on the way out.
    await this.#teardown;

    const source = this.#source;
    const video = this.#video;
    if (generation !== this.#generation || !source?.url || !source.namespace || !video) return;

    const support = Player.checkSupport();

    if (!support.supported) {
      const error = new MediaError(undefined, MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED, true);

      error.data = { support };
      this.#fail(error);
      return;
    }

    const canvas = video.parentNode?.querySelector('canvas') ?? null;
    // Playa may build a LOC renderer even after `destroy()`, so it always gets a canvas. LOC video without a real one
    // fails at `ready`.
    const player = new Player(null, {
      ...source,
      video,
      canvas: canvas ?? document.createElement('canvas'),
      volume: this.#volume,
      muted: this.#muted,
    });

    this.#canvas = canvas;
    this.#player = player;
    this.#unsubscribes = [
      player.on('ready', () => this.#onReady(player, video, canvas)),
      player.on('qualitychange', ({ level }) => this.#onQualityChange(player, canvas, level)),
      player.on('play', () => this.#onPlay()),
      player.on('pause', () => this.#onPause()),
      player.on('playing', () => this.#onPlaying()),
      player.on('timeupdate', () => this.#onTimeUpdate(player)),
      player.on('seeking', () => this.#onSeeking()),
      player.on('seeked', () => this.#onSeeked(player)),
      player.on('durationchange', () => this.#updateLiveWindow()),
      player.on('stall', () => this.#onStall(player)),
      player.on('unstall', () => this.#endStall()),
      player.on('volumechange', ({ volume }) => this.#onVolumeChange(volume)),
      player.on('statechange', ({ state }) => this.#onStateChange(state)),
      player.on('ended', () => this.dispatchEvent(new Event('ended'))),
      player.on('error', ({ severity, code, message }) => this.#onError(player, severity, code, message)),
    ];
    this.#playerState = player.state;
    this.dispatchEvent(new Event('loadstart'));

    await player.load();
  }

  // Playa refuses to jump to live once it has seeked, so a seek to its newest entry takes the viewer back instead.
  // Before any seek a refusal means there is nothing newer or Playa is not playing, and seeking would end the jump for
  // the session. While paused that entry still follows the live edge, since Playa keeps its media timeline forwarded.
  // An `accessibleWindowTime` window empties if the timeline stops arriving, and Playa then rejects the seek before
  // announcing it, so it settles in place.
  #goLive(player: Player): boolean {
    if (player.jumpToLive()) return true;

    if (!this.#dvr || !this.#hasSeeked) return false;

    this.#seekToNewestEntry(player);
    return true;
  }

  #seekToNewestEntry(player: Player): void {
    this.#seek(player, player.duration ?? this.#seekableEnd * 1000);
  }

  // Until it has seeked, Playa resumes a pause at live, as what was published while paused never reached it; a seek
  // fetches it.
  #resumeInPlace(player: Player): void {
    const pausedAt = player.currentTime;

    this.#seek(player, Math.max(pausedAt, player.seekableStart ?? pausedAt));
    this.#resumingInPlace = true;
  }

  // A resume Playa cannot fetch, as once the relay has dropped where it paused, goes to the newest entry instead. That
  // seek is not a resume, so its own failure ends there.
  #resumeAtNewestEntry(player: Player): void {
    this.#resumingInPlace = false;
    queueMicrotask(() => {
      if (player === this.#player) this.#seekToNewestEntry(player);
    });
  }

  // Playa usually announces no seek it refuses, so a refused one settles in place, or leaves a pending seek to land;
  // one it announced ends as failed.
  #seek(player: Player, timeMs: number): void {
    const announcements = this.#seekAnnouncements;

    this.#resumingInPlace = false;
    player.seek(timeMs).then(
      () => {
        if (player === this.#player) this.#hasSeeked = true;
      },
      () => {
        if (player !== this.#player) return;

        if (this.#seekAnnouncements !== announcements) {
          if (this.#seeking) this.#onSeekFailed(player);
        } else if (!this.#seeking) this.#settleInPlace();
      }
    );
  }

  #settleInPlace(): void {
    this.dispatchEvent(new Event('seeking'));
    queueMicrotask(() => this.dispatchEvent(new Event('seeked')));
  }

  #abortPlay(message = 'The play() request was interrupted by a new load request.', name = 'AbortError'): void {
    this.#playAbort.abort(new DOMException(message, name));
    this.#playAbort = new AbortController();
  }

  // A media element's play steps after an error, without rebuilding the Player.
  async #playAfterError(error: MediaError, signal: AbortSignal): Promise<void> {
    if (this.#failedBeforeMetadata || error.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) {
      throw new DOMException(NO_SUPPORTED_SOURCES, 'NotSupportedError');
    }

    const canPlay = this.#readyState >= MediaReadyState.HAVE_FUTURE_DATA;

    if (this.#paused) {
      this.#paused = false;
      this.dispatchEvent(new Event('play'));
      this.dispatchEvent(new Event(canPlay ? 'playing' : 'waiting'));
    }

    // Pending until the next pause, load or detach rejects it.
    if (!canPlay) await abortable(new Promise<never>(noop), signal);
  }

  // Pending until a new Player plays. Once the retries run out it stays pending, as `#playAfterError` leaves it.
  async #playWhileReconnecting(reconnecting: Reconnecting, signal: AbortSignal): Promise<void> {
    if (this.#paused) {
      this.#paused = false;
      this.dispatchEvent(new Event('play'));
      this.dispatchEvent(new Event('waiting'));
    }

    if (reconnecting.loaded) this.#player?.play();

    await abortable(reconnecting.reconnected, signal);
  }

  #release(): void {
    const player = this.#player;
    const streamTypeKnown = this.streamType !== MediaStreamTypes.UNKNOWN;
    const targetLiveWindow = this.targetLiveWindow;
    const hadSeekable = !Number.isNaN(this.#seekableEnd);

    for (const unsubscribe of this.#unsubscribes) unsubscribe();

    this.#unsubscribes = [];
    this.#player = null;
    this.#playerState = null;
    this.#readyState = MediaReadyState.HAVE_NOTHING;
    this.#catalogTrack = undefined;
    this.#liveEdgeAnchor = null;
    this.#stall = null;
    this.#seeking = false;
    this.#seekableEnd = Number.NaN;
    this.#dvr = false;
    this.#hasSeeked = false;
    this.#resumingInPlace = false;
    this.#liveOnPlay = false;
    this.#stopLiveProgress();

    if (player) this.#teardown = player.destroy().catch(noop);

    // Back to the host template's state: Playa leaves the last LOC frame on the canvas.
    if (this.#video) this.#video.hidden = false;

    if (this.#canvas) {
      this.#canvas.hidden = true;
      this.#canvas.width = 0;
      this.#canvas.height = 0;
    }

    if (hadSeekable) this.dispatchEvent(new Event('progress'));

    if (!streamTypeKnown) return;

    this.dispatchEvent(new Event('streamtypechange'));
    this.#dispatchTargetLiveWindowChange(targetLiveWindow);
  }

  #dispatchTargetLiveWindowChange(previous: number): void {
    if (Object.is(previous, this.targetLiveWindow)) return;

    this.dispatchEvent(new Event('targetlivewindowchange'));
  }

  // Pending plays are rejected before `error`, so a play() from its listener is not.
  #fail(error: MediaError, beforeMetadata = this.#readyState < MediaReadyState.HAVE_METADATA): void {
    if (this.#error) return;

    this.#error = error;
    this.#failedBeforeMetadata = beforeMetadata;

    if (beforeMetadata) this.#abortPlay(NO_SUPPORTED_SOURCES, 'NotSupportedError');

    this.dispatchEvent(new ErrorEvent('error', { error, message: error.message }));
  }

  #failLoad(error: MediaError): void {
    const beforeMetadata = this.#readyState < MediaReadyState.HAVE_METADATA;

    this.#stopReconnecting();
    this.#release();
    this.#fail(error, beforeMetadata);
  }

  // Playa draws LOC video only on a canvas. Audio-only LOC has no video level and needs none.
  #failIfCanvasMissing(player: Player, canvas: HTMLCanvasElement | null): boolean {
    if (canvas || player.activeMediaType !== 'canvas' || player.levels.length === 0) return false;

    const reason = 'LOC video needs a <canvas> beside the <video>; none was found under its parent.';

    if (__DEV__) console.warn(`[openmoq-video] ${reason}`);

    const error = new MediaError(reason, MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED, true);

    error.data = { reason: 'canvas-required', activeMediaType: player.activeMediaType };
    this.#failLoad(error);
    return true;
  }

  #onReady(player: Player, video: HTMLVideoElement, canvas: HTMLCanvasElement | null): void {
    if (this.#failIfCanvasMissing(player, canvas)) return;

    const onCanvas = player.activeMediaType === 'canvas';
    const level = player.levels[player.currentLevel] ?? player.levels[0];

    if (canvas) {
      video.hidden = onCanvas;
      canvas.hidden = !onCanvas;

      if (level) sizeCanvas(canvas, level);
    }

    if (this.#readyState >= MediaReadyState.HAVE_METADATA) return;

    const targetLiveWindow = this.targetLiveWindow;
    // Playa has no `isLive`, so liveness is read once from the catalog at `ready`; catalog updates are not reported.
    const catalogTracks = player.videoGroups.flatMap((group) => group.tracks);

    this.#catalogTrack = catalogTracks.find((track) => track.name === level?.trackName) ?? catalogTracks[0];
    this.#readyState = MediaReadyState.HAVE_METADATA;
    this.#dvr = this.streamType === MediaStreamTypes.LIVE && this.#hasLiveWindow(player);
    this.#seekableEnd = this.liveEdgeStart;
    this.dispatchEvent(new Event('loadedmetadata'));
    this.dispatchEvent(new Event('durationchange'));
    this.dispatchEvent(new Event('streamtypechange'));
    this.#dispatchTargetLiveWindowChange(targetLiveWindow);

    // Audio-only LOC never reports a first frame.
    const audioOnlyLoc = onCanvas && player.levels.length === 0;

    if (!this.#reconnecting) return;

    if (this.#paused) this.#reconnectPaused(player);
    else if (audioOnlyLoc) this.#reconnected(this.#reconnecting);
  }

  #onQualityChange(player: Player, canvas: HTMLCanvasElement | null, level: Level): void {
    if (this.#failIfCanvasMissing(player, canvas)) return;

    if (canvas) sizeCanvas(canvas, level);
  }

  // Playa reaches `ended` without the `timeupdate` and `pause` (when playing) a media element fires before `ended`.
  #onStateChange(state: PlayerState): void {
    this.#playerState = state;

    if (state !== 'playing' && state !== 'paused') this.#stopLiveProgress();

    if (state !== 'ended') return;

    this.#stall = null;
    this.#seekableEnd = Number.NaN;
    this.dispatchEvent(new Event('progress'));
    this.dispatchEvent(new Event('timeupdate'));

    if (this.#paused) return;

    this.#paused = true;
    this.dispatchEvent(new Event('pause'));
  }

  // Only a fatal error stops playback; Playa keeps going after a recoverable one. A failed seek is followed by no
  // `seeked`: playback stays where it was, or Playa takes it back to live.
  #onError(player: Player, severity: 'fatal' | 'recoverable', code: number, message: string): void {
    if (severity !== 'fatal') {
      if (code !== PlayerErrorCode.SEEK_FAILED || !this.#seeking) return;

      const resumingInPlace = this.#resumingInPlace;

      this.#onSeekFailed(player);

      if (resumingInPlace) this.#resumeAtNewestEntry(player);

      return;
    }

    if (this.#reconnecting) {
      this.#failAttempt({ playaErrorCode: code, message });
      return;
    }

    if (__DEV__) console.warn(`[openmoq-video] Playa failed with error 0x${code.toString(16)}: ${message}`);

    const mediaErrorCode = playaErrorCodeToMediaErrorCode[code] ?? MediaError.MEDIA_ERR_CUSTOM;
    const useCanonicalMessage = mediaErrorCode !== MediaError.MEDIA_ERR_CUSTOM;
    const error = new MediaError(useCanonicalMessage ? undefined : message, mediaErrorCode, true);

    error.data = { playaErrorCode: code, message };

    // Right after a reconnect, a refusal or a missing first frame means the publisher is not back yet, so the outage
    // that reconnect ended goes on.
    const justReconnected = performance.now() - this.#reconnectedAt < RECONNECT_BUDGET_RESET_MS;
    const outageGoesOn = justReconnected && reconnectRefusals.has(code);
    const canReconnect = reconnectTriggers.has(code) || outageGoesOn;

    if (this.#reconnect && !this.#error && canReconnect && this.streamType === MediaStreamTypes.LIVE) {
      if (outageGoesOn) this.#startReconnecting(this.#reconnectedFrom ?? error, { playaErrorCode: code, message });
      else this.#startReconnecting(error);

      return;
    }

    this.#seeking = false;
    this.#fail(error);
  }

  // A stream that keeps failing is reported at once. An outage that goes on, with its last failure, counts only once.
  // The dead Player is unsubscribed at once, since it can still report frames, stalls and a second fatal error, and
  // released once Playa has finished dispatching this one.
  #startReconnecting(error: MediaError, lastFailure?: ReconnectFailure): void {
    const now = performance.now();

    if (!lastFailure) {
      this.#reconnectIncidents = [
        ...this.#reconnectIncidents.filter((at) => now - at < RECONNECT_INCIDENT_WINDOW_MS),
        now,
      ];

      if (this.#reconnectIncidents.length > MAX_RECONNECT_INCIDENTS) {
        error.data = { ...error.data, reconnectAttempts: 0, capped: true };
        this.#seeking = false;
        this.#fail(error);
        return;
      }
    }

    if (now - this.#reconnectedAt >= RECONNECT_BUDGET_RESET_MS) this.#reconnectAttempts = 0;

    for (const unsubscribe of this.#unsubscribes) unsubscribe();

    const reconnecting: Reconnecting = {
      error,
      timer: undefined,
      load: Promise.resolve(),
      loaded: false,
      lastFailure,
      reconnected: createPublicPromise(),
    };

    this.#unsubscribes = [];
    this.#reconnecting = reconnecting;
    queueMicrotask(() => {
      if (this.#reconnecting !== reconnecting) return;

      this.#release();
      this.dispatchEvent(new Event('emptied'));

      if (!this.#paused) this.dispatchEvent(new Event('waiting'));

      this.#scheduleAttempt(reconnecting);
    });
  }

  #scheduleAttempt(reconnecting: Reconnecting): void {
    const { attempts, delaysMs } = this.#reconnectOptions();

    if (this.#reconnectAttempts >= attempts) {
      this.#giveUp();
      return;
    }

    const attempt = ++this.#reconnectAttempts;
    const delay = delaysMs[Math.min(attempt, delaysMs.length) - 1] ?? 0;
    const wait = delay * (1 + RECONNECT_JITTER * (2 * Math.random() - 1));

    if (__DEV__)
      console.warn(`[openmoq-video] Reconnecting (attempt ${attempt}/${attempts} in ${Math.round(wait)} ms).`);

    reconnecting.timer = setTimeout(() => this.#attempt(reconnecting), wait);
  }

  // Each attempt has its own generation, so a late completion of one that timed out cannot fail the next. Its timeout
  // starts once the previous Player is torn down, which a frozen relay can hold up.
  async #attempt(reconnecting: Reconnecting): Promise<void> {
    const generation = ++this.#generation;

    await this.#teardown;

    if (generation !== this.#generation) return;

    const { attemptTimeoutMs } = this.#reconnectOptions();

    reconnecting.timer = setTimeout(() => this.#failAttempt({ timedOut: true }, generation), attemptTimeoutMs);
    reconnecting.load = this.#rebuild(generation);
    reconnecting.load.then(
      () => this.#onAttemptLoaded(reconnecting, generation),
      (cause) => this.#failAttempt({ cause }, generation)
    );
  }

  #onAttemptLoaded(reconnecting: Reconnecting, generation: number): void {
    if (generation !== this.#generation) return;

    reconnecting.loaded = true;

    if (!this.#paused) this.#player?.play();
  }

  // Counted once per Player: its `load()` can reject after its fatal error, and its listeners are gone by then.
  #failAttempt(failure: ReconnectFailure, generation = this.#generation): void {
    const reconnecting = this.#reconnecting;
    if (!reconnecting || generation !== this.#generation) return;

    const code = failure.playaErrorCode;

    clearTimeout(reconnecting.timer);
    reconnecting.lastFailure = failure;
    reconnecting.loaded = false;
    this.#generation++;
    this.#release();

    if (isUndefined(code) || reconnectTriggers.has(code) || reconnectRefusals.has(code))
      this.#scheduleAttempt(reconnecting);
    else this.#giveUp();
  }

  // Ends the outage for a paused attempt that has its catalog, with the next play() at live. Not for a CMAF Player
  // paused after play(): Playa fails it at its first-frame deadline.
  #reconnectPaused(player: Player): void {
    if (!this.#reconnecting || (player.activeMediaType === 'video' && player.state === 'paused')) return;

    this.#liveOnPlay = true;
    this.#reconnected(this.#reconnecting);
  }

  // A later `play()` waits for this Player's load, as after any load.
  #reconnected(reconnecting: Reconnecting): void {
    clearTimeout(reconnecting.timer);
    this.#reconnecting = null;
    this.#reconnectedAt = performance.now();
    this.#reconnectedFrom = reconnecting.error;
    this.#loading = reconnecting.load.catch(noop);
    reconnecting.reconnected.resolve();

    if (this.#paused) this.#startLiveProgress();
  }

  // Reported as after metadata, so `play()` does not reject: a media element that loses its network then does not.
  #giveUp(): void {
    const reconnecting = this.#reconnecting;
    if (!reconnecting) return;

    const { error: trigger, lastFailure } = reconnecting;
    const code = lastFailure?.playaErrorCode;
    const failedToConnect = !!lastFailure && (isUndefined(code) || reconnectRefusals.has(code));
    const error = new MediaError(undefined, failedToConnect ? MediaError.MEDIA_ERR_NETWORK : trigger.code, true);

    error.data = { ...trigger.data, reconnectAttempts: this.#reconnectAttempts, lastFailure };

    if (__DEV__)
      console.warn(`[openmoq-video] Gave up reconnecting after ${this.#reconnectAttempts} attempts.`, lastFailure);

    clearTimeout(reconnecting.timer);
    this.#reconnecting = null;
    this.#generation++;
    this.#release();
    this.#fail(error, false);
  }

  #stopReconnecting(): void {
    clearTimeout(this.#reconnecting?.timer);
    this.#reconnecting = null;
  }

  #reconnectOptions(): Required<OpenMoqReconnectOptions> {
    const options = isBoolean(this.#reconnect) ? {} : this.#reconnect;

    return {
      attempts: options.attempts ?? RECONNECT_DEFAULTS.attempts,
      delaysMs: options.delaysMs ?? RECONNECT_DEFAULTS.delaysMs,
      attemptTimeoutMs: options.attemptTimeoutMs ?? RECONNECT_DEFAULTS.attemptTimeoutMs,
    };
  }

  // Playa keeps reporting `muted: true` until `unmute()` settles, so only the level is taken from here.
  #onVolumeChange(volume: number): void {
    this.#volume = volume;
    this.dispatchEvent(new Event('volumechange'));
  }

  // Only the adapter mutes and unmutes Playa, so its mute is read back once an unmute settles.
  #syncMuted(player: Player): void {
    if (player !== this.#player || player.muted === this.#muted) return;

    this.#muted = player.muted;
    this.dispatchEvent(new Event('volumechange'));
  }

  #onPlay(): void {
    if (!this.#paused) return;

    const stall = this.#stall;

    // Playa's CMAF time can be ahead of the stall by the time it resumes, with no new data, so only a later advance ends it.
    if (stall && !stall.onCanvas && this.#player) stall.currentTime = this.#player.currentTime;

    this.#paused = false;
    this.dispatchEvent(new Event('play'));

    if (this.#readyState >= MediaReadyState.HAVE_FUTURE_DATA) this.#dispatchPlaying();
    else this.dispatchEvent(new Event('waiting'));
  }

  // Playa emits no `timeupdate` with `pause`, which a media element fires just before it.
  #onPause(): void {
    if (this.#paused) return;

    this.#paused = true;
    this.dispatchEvent(new Event('timeupdate'));
    this.dispatchEvent(new Event('pause'));
    this.#startLiveProgress();
  }

  // The store re-reads `seekable`, and while paused `liveEdgeStart`, only on events, so a live stream fires `progress`
  // as its edge moves, as a media element does while it loads.
  #startLiveProgress(): void {
    if (this.streamType !== MediaStreamTypes.LIVE || this.#liveProgressInterval !== null) return;

    this.#liveProgressInterval = setInterval(() => this.#updateLiveWindow(), 1_000);
  }

  // Playa announces no change to whether it can seek, such as losing its timeline on a session handover, so the window
  // is read again on each tick as well as with the newest entry.
  #updateLiveWindow(): void {
    const player = this.#player;
    if (!player || this.streamType !== MediaStreamTypes.LIVE) return;

    const targetLiveWindow = this.targetLiveWindow;

    this.#dvr = this.#hasLiveWindow(player);
    this.#seekableEnd = this.liveEdgeStart;
    this.dispatchEvent(new Event('progress'));
    this.#dispatchTargetLiveWindowChange(targetLiveWindow);
  }

  // A window opens only with a start. Playa can lose the start while it still covers the timeline (with an
  // `accessibleWindowTime`, the start slides on wall time, and passes the newest entry when the timeline stops
  // arriving), so an open window then stays open and empty.
  #hasLiveWindow(player: Player): boolean {
    if (!player.seekable || isUndefined(player.duration)) return false;

    return this.#dvr || !isUndefined(player.seekableStart);
  }

  #stopLiveProgress(): void {
    if (this.#liveProgressInterval === null) return;

    clearInterval(this.#liveProgressInterval);
    this.#liveProgressInterval = null;
  }

  #onSeeking(): void {
    this.#seeking = true;
    this.#seekAnnouncements++;
    this.dispatchEvent(new Event('seeking'));
  }

  // Playa can announce a jump within `jumpToLive()`, before the caller listens for `seeked`. A LOC jump leaves
  // `currentTime` where it was and fires no `playing`, so the edge restarts from it here.
  #onSeeked(player: Player): void {
    queueMicrotask(() => {
      if (player !== this.#player) return;

      if (player.activeMediaType === 'canvas') this.#anchorLiveEdge();

      // A SEEK_FAILED that Playa reports while a later seek prepares has already ended that seek.
      if (!this.#seeking) return;

      this.#seeking = false;
      this.#resumingInPlace = false;
      this.dispatchEvent(new Event('seeked'));
    });
  }

  // Playa can report one failed seek more than once, and a media element fires one `seeked` per seek.
  #onSeekFailed(player: Player): void {
    this.#seeking = false;
    queueMicrotask(() => {
      if (player === this.#player) this.dispatchEvent(new Event('seeked'));
    });
  }

  #anchorLiveEdge(): void {
    this.#liveEdgeAnchor = { currentTime: this.currentTime, wallTime: performance.now() };
  }

  // Playa reports its first rendered frame, which the MSE path presents before `play()`. Starting after it is announced
  // by `#onPlay`.
  #onPlaying(): void {
    // Playa can still report frames and stalls after a fatal error.
    if (this.#error) return;

    if (this.#stall) {
      this.#endStall();
      return;
    }

    if (this.#readyState === MediaReadyState.HAVE_ENOUGH_DATA) return;

    this.#readyState = MediaReadyState.HAVE_ENOUGH_DATA;

    for (const type of ['loadeddata', 'canplay', 'canplaythrough']) {
      this.dispatchEvent(new Event(type));
    }

    if (!this.paused) this.#dispatchPlaying();

    if (this.#reconnecting) this.#reconnected(this.#reconnecting);
  }

  // Before the first frame the store already shows waiting from `play`, and while paused there is nothing to show.
  #onStall(player: Player): void {
    if (this.#error || this.#readyState < MediaReadyState.HAVE_FUTURE_DATA || this.paused) return;

    const onCanvas = player.activeMediaType === 'canvas';

    this.#stall = { currentTime: player.currentTime, onCanvas, renderedAtUs: player.videoPresentation?.renderedAtUs };
    this.#readyState = MediaReadyState.HAVE_CURRENT_DATA;
    this.dispatchEvent(new Event('timeupdate'));
    this.dispatchEvent(new Event('waiting'));
  }

  // Time-based, since Playa sends no `unstall` for a stall it cancels or skips (jump to live, gap-jump).
  #onTimeUpdate(player: Player): void {
    const stall = this.#stall;

    if (stall && hasResumed(player, stall)) this.#endStall();

    this.dispatchEvent(new Event('timeupdate'));
  }

  #endStall(): void {
    if (this.#error || !this.#stall) return;

    this.#stall = null;
    this.#readyState = MediaReadyState.HAVE_ENOUGH_DATA;
    this.dispatchEvent(new Event('canplay'));

    if (!this.paused) this.#dispatchPlaying();

    this.dispatchEvent(new Event('canplaythrough'));
  }

  #dispatchPlaying(): void {
    // Playa resumes LOC at live, but its LOC play time counts only time played, so the edge is re-anchored.
    if (!this.#liveEdgeAnchor || this.#player?.activeMediaType === 'canvas') this.#anchorLiveEdge();

    this.#startLiveProgress();
    this.dispatchEvent(new Event('playing'));
  }
}

/** @internal */
export class OpenMoqAdapter extends OpenMoqMediaTracksMixin(MediaTracksMixin(OpenMoqAdapterCore)) {}

// Every field counts, including any `PlayerOptions` field passed beside the typed ones, since the Player gets them all.
// A `certHash` is compared by its bytes: a page usually decodes a new buffer from the same hex on every render.
function isSameSource(a: OpenMoqSource | null, b: OpenMoqSource | null): boolean {
  if (a === b) return true;

  if (!a || !b) return false;

  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);

  for (const key of keys) {
    // SAFETY: an own key of either source, read as one of its fields.
    const field = key as keyof OpenMoqSource;
    const same = field === 'certHash' ? isSameBytes(a.certHash, b.certHash) : Object.is(a[field], b[field]);
    if (!same) return false;
  }

  return true;
}

function isSameBytes(a?: ArrayBuffer, b?: ArrayBuffer): boolean {
  if (!a || !b) return a === b;

  if (a.byteLength !== b.byteLength) return false;

  const bytesA = new Uint8Array(a);
  const bytesB = new Uint8Array(b);

  return bytesA.every((byte, index) => byte === bytesB[index]);
}

function hasResumed(player: Player, stall: Stall): boolean {
  if (!stall.onCanvas) return player.currentTime > stall.currentTime;

  const renderedAtUs = player.videoPresentation?.renderedAtUs;

  return !isUndefined(renderedAtUs) && renderedAtUs !== stall.renderedAtUs;
}

function shiftTimeRanges(ranges: TimeRangeLike, offset: number): TimeRangeLike {
  return {
    length: ranges.length,
    start: (index) => ranges.start(index) + offset,
    end: (index) => ranges.end(index) + offset,
  };
}

// Playa draws each frame scaled to the canvas bitmap and never resizes it. Assigning a dimension clears the bitmap,
// even when the value is unchanged.
function sizeCanvas(canvas: HTMLCanvasElement, { width, height }: Level): void {
  if (canvas.width === width && canvas.height === height) return;

  canvas.width = width;
  canvas.height = height;
}
