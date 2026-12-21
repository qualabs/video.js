import type { MediaControlsState, MediaLiveState, MediaPlaybackState } from '@videojs/media';
import { defaults } from '@videojs/utils/object';
import type { NonNullableObject } from '@videojs/utils/types';

export type ControlsVisibility = 'auto' | 'always';

export interface ControlsProps {
  /** Whether controls follow player visibility state or remain visible. */
  visibility?: ControlsVisibility | undefined;
}

/**
 * The playback state the controls read.
 *
 * @internal
 */
export type ControlsPlaybackState = Pick<MediaPlaybackState, 'started'>;

/**
 * The live state the controls read.
 *
 * @internal
 */
export type ControlsLiveState = Pick<MediaLiveState, 'targetLiveWindow'>;

export interface ControlsState {
  /** Whether the controls are visible. */
  visible: boolean;
  /** Whether the user has recently interacted with the player. */
  userActive: boolean;
  /**
   * Whether playback has started. A pending autoplay doesn't count, so a refused one never shows the controls; the play
   * button hides while it is pending instead.
   */
  started: boolean;
  /**
   * Whether the stream is live and keeps its whole history seekable (`targetLiveWindow` is `Infinity`), such as an HLS
   * event playlist. Live skins show their timeline only then.
   */
  dvr: boolean;
}

/** @internal */
export class ControlsCore {
  static readonly defaultProps: NonNullableObject<ControlsProps> = {
    visibility: 'auto',
  };

  #props = { ...ControlsCore.defaultProps };
  #media: MediaControlsState | null = null;
  #playback: ControlsPlaybackState | null = null;
  #live: ControlsLiveState | null = null;

  constructor(props?: ControlsProps) {
    if (props) this.setProps(props);
  }

  setProps(props: ControlsProps): void {
    this.#props = defaults(props, ControlsCore.defaultProps);
  }

  setMedia(media: MediaControlsState | null): void {
    this.#media = media;
  }

  setPlayback(playback: ControlsPlaybackState | null): void {
    this.#playback = playback;
  }

  setLive(live: ControlsLiveState | null): void {
    this.#live = live;
  }

  getState(): ControlsState | null {
    const media = this.#media;
    const playback = this.#playback;

    const started = !!playback?.started;
    const dvr = this.#live?.targetLiveWindow === Number.POSITIVE_INFINITY;

    if (!media) return this.#props.visibility === 'always' ? { visible: true, userActive: true, started, dvr } : null;

    return {
      // A viewer who hid the controls hides them even where the skin keeps them visible.
      visible: media.controls !== false && (this.#props.visibility === 'always' || media.controlsVisible),
      userActive: media.userActive,
      started,
      dvr,
    };
  }
}

/** @internal */
export namespace ControlsCore {
  export type Props = ControlsProps;
  export type State = ControlsState;
  export type PlaybackState = ControlsPlaybackState;
  export type LiveState = ControlsLiveState;
}
