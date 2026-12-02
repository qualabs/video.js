import { type Level, Player, type PlayerOptions, type PlayerState } from '@openmoq/playa';
import { PlayerErrorCode } from '@openmoq/player'; // Temporary until openmoq/moq-playa#95 exports it from Playa.
import {
  MediaError,
  MediaReadyState,
  type MediaReadyStateValue,
  type MediaStreamType,
  MediaStreamTypes,
  NO_TIME_RANGES_YET,
  type Video,
} from '@videojs/media';
import { createTimeRange } from '@videojs/media/dom';
import { MediaTracksMixin } from '@videojs/media/media-tracks';
import { noop } from '@videojs/utils/function';

import { OpenMoqMediaTracksMixin } from './media-tracks';

const playaErrorCodeToMediaErrorCode = new Map<number, number>([
  [PlayerErrorCode.CONTROL_STREAM_LOST, MediaError.MEDIA_ERR_NETWORK],
  [PlayerErrorCode.DATA_STREAM_RESET, MediaError.MEDIA_ERR_NETWORK],
  [PlayerErrorCode.DATAGRAM_DECODE_ERROR, MediaError.MEDIA_ERR_NETWORK],
  [PlayerErrorCode.CONNECTION_LOST, MediaError.MEDIA_ERR_NETWORK],
  [PlayerErrorCode.REQUEST_UPDATE_FAILED, MediaError.MEDIA_ERR_NETWORK],
  [PlayerErrorCode.MEDIA_STARVED, MediaError.MEDIA_ERR_NETWORK],
  [PlayerErrorCode.VIDEO_DECODE_ERROR, MediaError.MEDIA_ERR_DECODE],
  [PlayerErrorCode.AUDIO_DECODE_ERROR, MediaError.MEDIA_ERR_DECODE],
  [PlayerErrorCode.MEDIA_ELEMENT_WEDGED, MediaError.MEDIA_ERR_DECODE],
  [PlayerErrorCode.MEDIA_GAP_UNRECOVERABLE, MediaError.MEDIA_ERR_DECODE],
  [PlayerErrorCode.CODEC_UNSUPPORTED, MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED],
  [PlayerErrorCode.CATALOG_PARSE_ERROR, MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED],
  [PlayerErrorCode.CATALOG_DELTA_ERROR, MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED],
  [PlayerErrorCode.CMAF_INIT_INVALID, MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED],
  [PlayerErrorCode.CMAF_INIT_TIMEOUT, MediaError.MEDIA_ERR_DECODE],
  [PlayerErrorCode.CATALOG_WAIT_TIMEOUT, MediaError.MEDIA_ERR_NETWORK],
  [PlayerErrorCode.SEEK_FAILED, MediaError.MEDIA_ERR_CUSTOM],
  [PlayerErrorCode.LOAD_FAILED, MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED],
  [PlayerErrorCode.SUBSCRIPTION_REFUSED, MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED],
  [PlayerErrorCode.ALL_TRACKS_REFUSED, MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED],
  [PlayerErrorCode.SELECTION_FAILED, MediaError.MEDIA_ERR_CUSTOM],
]);

/**
 * Connection fields for one broadcast, passed to the playa `Player` as-is.
 *
 * @internal
 */
export type OpenMoqSource = Pick<PlayerOptions, 'url' | 'namespace' | 'catalogTrackName' | 'certHash' | 'draftVersion'>;

// A forward target this close to the playhead is the same position, not a request to move.
const SEEK_EPSILON = 0.1;
// The store's live edge is refreshed by the 1 s `progress`, so a target this close to the edge still means "go live".
const LIVE_EDGE_TOLERANCE = 1;
// Playa's own `targetAheadSec`: how far behind the end of the buffer it keeps the playhead when it chases live.
const LIVE_JUMP_BEHIND_BUFFER_END = 2;
// Playa fails a playhead stuck at a buffer hole after 10 s, so a jump still waiting by then will not happen.
const PENDING_LIVE_JUMP_TIMEOUT = 10_000;

type CatalogVideoTrack = Player['videoGroups'][number]['tracks'][number];

interface LiveEdgeAnchor {
  currentTime: number;
  wallTime: number;
}

/** @internal */
export interface OpenMoqAdapterProps {
  src: string;
  source: OpenMoqSource | null;
}

class OpenMoqAdapterCore extends EventTarget implements Partial<Video> {
  static readonly defaultProps: OpenMoqAdapterProps = {
    src: '',
    source: null,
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
  #error: MediaError | null = null;
  #volume = 1;
  #muted = false;
  #catalogTrack: CatalogVideoTrack | undefined;
  #liveEdgeAnchor: LiveEdgeAnchor | null = null;
  #liveTickInterval: ReturnType<typeof setInterval> | null = null;
  #pendingLiveJumpDeadline: number | null = null;
  // Last `play()`/`pause()` call, so a `pause()` while `load()` is in flight wins over an earlier `play()`.
  #wantsPlay = false;
  // Guards async player creation across source changes and attach/detach cycles.
  #generation = 0;
  #loading: Promise<void> = Promise.resolve();
  #teardown: Promise<void> = Promise.resolve();

  /** The playa `Player` for the current source (null until one is created). */
  get engine(): Player | null {
    return this.#player;
  }

  get target(): HTMLVideoElement | null {
    return this.#video;
  }

  /** Bind the `<video>` and the `<canvas>` the host renders beside it; playa draws into whichever the catalog needs. */
  attach(target: HTMLVideoElement | null): void {
    if (!target) {
      this.detach();
      return;
    }

    if (this.#video === target) return;

    if (this.#video) this.detach();

    this.#video = target;
    this.#canvas = target.parentNode?.querySelector('canvas') ?? null;
    this.#reload();
  }

  detach(): void {
    if (!this.#video) return;

    this.#generation++;
    this.#release();
    this.#video = null;
    this.#canvas = null;
  }

  destroy(): void {
    this.detach();
  }

  get src(): string {
    return this.#source?.url ?? '';
  }
  /** Relay URL. Setting it keeps the rest of `source`. */
  set src(value: string) {
    this.source = value ? { namespace: '', ...this.#source, url: value } : null;
  }

  get currentSrc(): string {
    return this.#player ? this.src : '';
  }

  get source(): OpenMoqSource | null {
    return this.#source;
  }
  set source(value: OpenMoqSource | null) {
    if (value === this.#source) return;

    this.#source = value;
    this.#reload();
    this.dispatchEvent(new Event('sourcechange'));
  }

  get readyState(): MediaReadyStateValue {
    return this.#readyState;
  }

  load(): void {
    this.#reload();
  }

  get paused(): boolean {
    return this.#player?.state !== 'playing';
  }

  get ended(): boolean {
    return this.#playerState === 'ended';
  }

  get seeking(): boolean {
    return false;
  }

  get streamType(): MediaStreamType {
    if (this.#readyState < MediaReadyState.HAVE_METADATA) return MediaStreamTypes.UNKNOWN;

    return this.#catalogTrack?.isLive === false ? MediaStreamTypes.ON_DEMAND : MediaStreamTypes.LIVE;
  }

  // Playa cannot seek back yet, so live is a sliding window.
  get targetLiveWindow(): number {
    return this.streamType === MediaStreamTypes.LIVE ? 0 : Number.NaN;
  }

  // Temporary until Playa exposes its live edge (openmoq/moq-playa#92). It starts at the newest group, then runs on
  // wall time from `playing`, so a pause leaves the playhead behind it, and so does a CMAF stall (LOC play time runs through stalls).
  get liveEdgeStart(): number {
    if (this.streamType !== MediaStreamTypes.LIVE || this.ended) return Number.NaN;

    const anchor = this.#liveEdgeAnchor;
    if (!anchor) return this.currentTime;

    return anchor.currentTime + (performance.now() - anchor.wallTime) / 1000;
  }

  // The current position up to the live edge, the only place ahead Playa can go.
  get seekable() {
    const liveEdgeStart = this.liveEdgeStart;

    return Number.isFinite(liveEdgeStart)
      ? createTimeRange(Math.min(this.currentTime, liveEdgeStart), liveEdgeStart)
      : NO_TIME_RANGES_YET;
  }

  // LOC frames go to the canvas, which has no buffer to report.
  get buffered() {
    const video = this.#video;

    return video && this.#player?.activeMediaType === 'video' ? video.buffered : NO_TIME_RANGES_YET;
  }

  get error(): MediaError | null {
    return this.#error;
  }

  async play(): Promise<void> {
    this.#wantsPlay = true;

    await this.#loading;

    const player = this.#player;
    if (!this.#wantsPlay || (player?.state !== 'loading' && player?.state !== 'paused')) return;

    player.play();
  }

  pause(): void {
    this.#wantsPlay = false;

    // Playa throws when pausing from any state but `playing`.
    if (this.#player?.state === 'playing') this.#player.pause();
  }

  get volume(): number {
    return this.#volume;
  }
  // Throws as `HTMLMediaElement` does; playa would clamp the level, and its `<video>` throws on a non-finite one.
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

  // CMAF: <video>.currentTime; LOC: elapsed playback time.
  get currentTime(): number {
    return (this.#player?.currentTime ?? 0) / 1000;
  }
  // Playa can only go to live, so a target ahead of the playhead or at the edge goes there and any other is ignored.
  // Every seek settles at once, so callers awaiting `seeked` resume even when the jump waits for data.
  set currentTime(value: number) {
    this.dispatchEvent(new Event('seeking'));

    if (this.#isLiveEdgeTarget(value)) this.#seekToLive();
    else this.#pendingLiveJumpDeadline = null;

    queueMicrotask(() => this.dispatchEvent(new Event('seeked')));
  }

  get duration(): number {
    if (this.streamType === MediaStreamTypes.LIVE) return Number.POSITIVE_INFINITY;

    return (this.#catalogTrack?.trackDuration ?? Number.NaN) / 1000;
  }

  #reload(): void {
    const generation = ++this.#generation;

    this.#loading = this.#rebuild(generation).catch((cause) => {
      if (generation !== this.#generation) return;

      if (__DEV__) console.warn('[openmoq-video] Failed to load the source.', cause);

      const error = new MediaError(undefined, MediaError.MEDIA_ERR_NETWORK, true);

      error.data = { cause };
      this.#fail(error);
    });
  }

  async #rebuild(generation: number): Promise<void> {
    const replaced = !!this.#player;

    this.#release();

    if (replaced) this.dispatchEvent(new Event('emptied'));

    // Players borrow the same `<video>`, and a destroyed one still clears its `src` on the way out.
    await this.#teardown;

    const source = this.#source;
    const video = this.#video;
    const canvas = this.#canvas;
    if (generation !== this.#generation || !source?.url || !source.namespace || !video || !canvas) return;

    const support = Player.checkSupport(); // Counts WebSocket as supported until openmoq/moq-playa#96.

    if (!support.supported) {
      const error = new MediaError(undefined, MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED, true);

      error.data = { support };
      this.#fail(error);
      return;
    }

    const player = new Player(null, { ...source, video, canvas, volume: this.#volume, muted: this.#muted });

    this.#player = player;
    this.#unsubscribes = [
      player.on('ready', () => this.#onReady(player, video, canvas)),
      player.on('qualitychange', ({ level }) => sizeCanvas(canvas, level)),
      player.on('play', () => this.#onPlay()),
      player.on('pause', () => this.#onPause()),
      player.on('playing', () => this.#onPlaying()),
      player.on('timeupdate', () => this.dispatchEvent(new Event('timeupdate'))),
      player.on('volumechange', ({ volume }) => this.#onVolumeChange(volume)),
      player.on('statechange', ({ state }) => this.#onStateChange(state)),
      player.on('ended', () => this.dispatchEvent(new Event('ended'))),
      player.on('error', ({ severity, code, message }) => this.#onError(severity, code, message)),
    ];
    this.#playerState = player.state;
    this.dispatchEvent(new Event('loadstart'));

    await player.load();
  }

  #release(): void {
    const player = this.#player;
    const streamTypeKnown = this.streamType !== MediaStreamTypes.UNKNOWN;
    const targetLiveWindow = this.targetLiveWindow;

    for (const unsubscribe of this.#unsubscribes) unsubscribe();

    this.#unsubscribes = [];
    this.#player = null;
    this.#playerState = null;
    this.#readyState = MediaReadyState.HAVE_NOTHING;
    this.#error = null;
    this.#catalogTrack = undefined;
    this.#liveEdgeAnchor = null;
    this.#stopLiveTick();

    if (player) this.#teardown = player.destroy().catch(noop);

    if (!streamTypeKnown) return;

    this.dispatchEvent(new Event('streamtypechange'));
    this.#dispatchTargetLiveWindowChange(targetLiveWindow);
  }

  #dispatchTargetLiveWindowChange(previous: number): void {
    if (Object.is(previous, this.targetLiveWindow)) return;

    this.dispatchEvent(new Event('targetlivewindowchange'));
  }

  #fail(error: MediaError): void {
    if (this.#error) return;

    this.#error = error;
    this.dispatchEvent(new ErrorEvent('error', { error, message: error.message }));
  }

  #onReady(player: Player, video: HTMLVideoElement, canvas: HTMLCanvasElement): void {
    const onCanvas = player.activeMediaType === 'canvas';
    const level = player.levels[player.currentLevel] ?? player.levels[0];

    video.hidden = onCanvas;
    canvas.hidden = !onCanvas;

    if (level) sizeCanvas(canvas, level);

    if (this.#readyState >= MediaReadyState.HAVE_METADATA) return;

    const targetLiveWindow = this.targetLiveWindow;
    // Temporary until Playa exposes isLive (openmoq/moq-playa#93). Read once at ready; catalog updates are not reported.
    const catalogTracks = player.videoGroups.flatMap((group) => group.tracks);

    this.#catalogTrack = catalogTracks.find((track) => track.name === level?.trackName) ?? catalogTracks[0];
    this.#readyState = MediaReadyState.HAVE_METADATA;
    this.dispatchEvent(new Event('loadedmetadata'));
    this.dispatchEvent(new Event('durationchange'));
    this.dispatchEvent(new Event('streamtypechange'));
    this.#dispatchTargetLiveWindowChange(targetLiveWindow);
  }

  // Playa reaches `ended` without the `timeupdate` and `pause` (when playing) a media element fires before `ended`.
  #onStateChange(state: PlayerState): void {
    const previous = this.#playerState;

    this.#playerState = state;

    if (state !== 'playing' && state !== 'paused') this.#stopLiveTick();

    if (state !== 'ended') return;

    this.dispatchEvent(new Event('timeupdate'));

    if (previous === 'playing') this.dispatchEvent(new Event('pause'));
  }

  // Only a fatal error stops playback; playa keeps going after a recoverable one.
  #onError(severity: 'fatal' | 'recoverable', code: number, message: string): void {
    if (severity !== 'fatal') return;

    if (__DEV__) console.warn(`[openmoq-video] Playa failed with error 0x${code.toString(16)}: ${message}`);

    const mediaErrorCode = playaErrorCodeToMediaErrorCode.get(code) ?? MediaError.MEDIA_ERR_CUSTOM;
    const useCanonicalMessage = mediaErrorCode !== MediaError.MEDIA_ERR_CUSTOM;
    const error = new MediaError(useCanonicalMessage ? undefined : message, mediaErrorCode, true);

    error.data = { playaErrorCode: code, message };
    this.#fail(error);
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
    this.dispatchEvent(new Event('play'));

    if (this.#readyState >= MediaReadyState.HAVE_FUTURE_DATA) this.#dispatchPlaying();
  }

  // Playa emits no `timeupdate` with `pause`, which a media element fires just before it.
  #onPause(): void {
    this.dispatchEvent(new Event('timeupdate'));
    this.dispatchEvent(new Event('pause'));

    this.#pendingLiveJumpDeadline = null;
  }

  // Not a Playa workaround: the store re-reads `liveEdgeStart` and `seekable` only on events such as `progress`, so the edge would look frozen.
  #startLiveTick(): void {
    if (this.streamType !== MediaStreamTypes.LIVE || this.#liveTickInterval !== null) return;

    this.#liveTickInterval = setInterval(() => this.#onLiveTick(), 1_000);
  }

  // A waiting jump runs on the tick, so it ends with it.
  #stopLiveTick(): void {
    this.#pendingLiveJumpDeadline = null;

    if (this.#liveTickInterval === null) return;

    clearInterval(this.#liveTickInterval);
    this.#liveTickInterval = null;
  }

  #onLiveTick(): void {
    const deadline = this.#pendingLiveJumpDeadline;

    if (deadline !== null && performance.now() < deadline) this.#jumpToNewestBuffer();
    else this.#pendingLiveJumpDeadline = null;

    this.dispatchEvent(new Event('progress'));
  }

  #isLiveEdgeTarget(value: number): boolean {
    const liveEdgeStart = this.liveEdgeStart;
    if (!this.#liveEdgeAnchor || !Number.isFinite(liveEdgeStart)) return false;

    return value >= this.currentTime + SEEK_EPSILON || Math.abs(value - liveEdgeStart) <= LIVE_EDGE_TOLERANCE;
  }

  // A paused stream resumes. LOC resumes at live and re-anchors on `playing`. CMAF jumps once newer data is buffered,
  // and never while paused: Playa keeps reporting the paused position until it plays again.
  #seekToLive(): void {
    const paused = this.paused;

    if (paused) void this.play();

    if (this.#player?.activeMediaType === 'canvas') {
      if (!paused) this.#anchorLiveEdge();

      return;
    }

    if (paused || !this.#jumpToNewestBuffer()) {
      this.#pendingLiveJumpDeadline = performance.now() + PENDING_LIVE_JUMP_TIMEOUT;
    }
  }

  // Playa's own chase never leaves the buffered range the playhead is in, so it cannot cross to newer data on its own.
  #jumpToNewestBuffer(): boolean {
    const video = this.#video;
    if (!video) return false;

    const { buffered } = video;
    const newest = buffered.length - 1;
    if (newest < 0 || buffered.start(newest) <= video.currentTime) return false;

    video.currentTime = Math.max(buffered.start(newest), buffered.end(newest) - LIVE_JUMP_BEHIND_BUFFER_END);
    this.#pendingLiveJumpDeadline = null;
    this.#anchorLiveEdge();

    return true;
  }

  #anchorLiveEdge(): void {
    this.#liveEdgeAnchor = { currentTime: this.currentTime, wallTime: performance.now() };
  }

  // Playa reports its first rendered frame, which the MSE path presents before `play()`. Starting after it is announced
  // by `#onPlay`.
  #onPlaying(): void {
    if (this.#readyState === MediaReadyState.HAVE_ENOUGH_DATA) return;

    this.#readyState = MediaReadyState.HAVE_ENOUGH_DATA;

    for (const type of ['loadeddata', 'canplay', 'canplaythrough']) {
      this.dispatchEvent(new Event(type));
    }

    if (!this.paused) this.#dispatchPlaying();
  }

  #dispatchPlaying(): void {
    // Temporary (openmoq/moq-playa#92): Playa resumes LOC at live, but its LOC play time only counts time played, so the edge restarts from it.
    if (!this.#liveEdgeAnchor || this.#player?.activeMediaType === 'canvas') this.#anchorLiveEdge();

    this.#startLiveTick();
    this.dispatchEvent(new Event('playing'));
  }
}

/** @internal */
export class OpenMoqAdapter extends OpenMoqMediaTracksMixin(MediaTracksMixin(OpenMoqAdapterCore)) {}

// Playa draws each frame scaled to the canvas bitmap and never resizes it. Assigning a dimension clears the bitmap,
// even when the value is unchanged.
function sizeCanvas(canvas: HTMLCanvasElement, { width, height }: Level): void {
  if (canvas.width === width && canvas.height === height) return;

  canvas.width = width;
  canvas.height = height;
}
