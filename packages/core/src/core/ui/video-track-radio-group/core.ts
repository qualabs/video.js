import type { MediaVideoTrack, MediaVideoTrackState } from '@videojs/media';
import { createState } from '@videojs/store';
import { defaults } from '@videojs/utils/object';
import { isUndefined } from '@videojs/utils/predicate';
import type { NonNullableObject } from '@videojs/utils/types';

import { resolveText, type Text, type Translator, translateText } from '../../i18n';
import {
  captionsText,
  commentaryText,
  signLanguageText,
  subtitlesText,
  trackNumberText,
  trackPositionText,
  videoText,
} from '../../i18n/text/menu';
import type { RadioOption, RadioOptionsState } from '../types';
import { resolveLabel } from '../utils/resolve-label';

/** @internal */
export interface VideoTrackRadioGroupProps {
  /** Custom label for the options group. */
  label?: Text | string | ((state: VideoTrackRadioGroupState) => Text | string) | undefined;
  /**
   * Custom formatter for visible track labels. A returned `Text` can use the `{number}` placeholder, which holds a
   * number that stays the same for the track while the source is loaded.
   */
  formatTrack?: ((track: MediaVideoTrack) => Text | string) | undefined;
  /** Whether video track selection is disabled. */
  disabled?: boolean | undefined;
}

/** @internal */
export interface VideoTrackRadioGroupOption extends RadioOption {}

/** @internal */
export interface VideoTrackRadioGroupState extends RadioOptionsState<VideoTrackRadioGroupOption> {}

const kindTexts: Partial<Record<string, Text>> = {
  sign: signLanguageText,
  commentary: commentaryText,
  captions: captionsText,
  subtitles: subtitlesText,
};

function formatTrackLabel(track: MediaVideoTrack): Text | string {
  if (track.label) return track.label;

  const kindText = track.kind ? kindTexts[track.kind] : undefined;
  if (kindText) return kindText;

  return trackNumberText;
}

/** @internal */
export class VideoTrackRadioGroupCore {
  static readonly defaultProps: NonNullableObject<VideoTrackRadioGroupProps> = {
    label: '',
    formatTrack: formatTrackLabel,
    disabled: false,
  };

  readonly state = createState<VideoTrackRadioGroupState>({
    options: [],
    value: '',
    disabled: true,
    hidden: true,
    availability: 'unavailable',
    label: '',
  });

  #props = { ...VideoTrackRadioGroupCore.defaultProps };
  #media: MediaVideoTrackState | null = null;
  #trackNumbers = new Map<string, number>();

  constructor(props?: VideoTrackRadioGroupProps) {
    if (props) this.setProps(props);
  }

  setProps(props: VideoTrackRadioGroupProps): void {
    this.#props = defaults(props, VideoTrackRadioGroupCore.defaultProps);
  }

  getLabel(state: VideoTrackRadioGroupState): Text | string {
    const label = resolveLabel(this.#props.label, state);
    if (label) return label;

    return videoText;
  }

  getTrackLabel(track: MediaVideoTrack): Text | string {
    return this.#props.formatTrack(track);
  }

  getAttrs(state: VideoTrackRadioGroupState) {
    return {
      'aria-label': this.getLabel(state),
      'aria-disabled': state.disabled ? 'true' : undefined,
      hidden: state.hidden ? '' : undefined,
    };
  }

  setMedia(media: MediaVideoTrackState): void {
    this.#media = media;
  }

  /**
   * @param translator - Translator of the rendered locale. Options are told apart by the names it renders; without one,
   *   by their English names.
   */
  getState(translator?: Translator): VideoTrackRadioGroupState {
    const media = this.#media!;
    const tracks = media.videoTrackList;
    const selected = tracks.find((track) => track.selected);
    const options = this.#getOptions(tracks, translator);
    const availability: VideoTrackRadioGroupState['availability'] = options.length > 1 ? 'available' : 'unavailable';

    this.state.patch({
      options,
      value: selected ? selected.id : '',
      disabled: this.#props.disabled || availability === 'unavailable',
      hidden: availability === 'unavailable',
      availability,
    });
    this.state.patch({ label: resolveText(this.getLabel(this.state.current)) });

    return this.state.current;
  }

  select(media: MediaVideoTrackState, value: string): void {
    if (this.#props.disabled) return;

    const hasValue = media.videoTrackList.some((track) => track.id === value);
    if (!hasValue) return;

    media.selectVideoTrack(value);
  }

  selectValue(media: MediaVideoTrackState, value: string): void {
    this.select(media, value);
  }

  /**
   * Number tracks in the order they first appear, so a track keeps its number when others are added or removed. A list
   * with no known track belongs to a new source, so numbering restarts.
   */
  #getTrackNumbers(tracks: readonly MediaVideoTrack[]): number[] {
    if (!tracks.some((track) => this.#trackNumbers.has(track.id))) this.#trackNumbers.clear();

    return tracks.map((track) => {
      let number = this.#trackNumbers.get(track.id);

      if (isUndefined(number)) {
        number = this.#trackNumbers.size + 1;
        this.#trackNumbers.set(track.id, number);
      }

      return number;
    });
  }

  /** Options that would share a name get an accessible name with their position, so each one can be told apart. */
  #getOptions(tracks: readonly MediaVideoTrack[], translator: Translator | undefined): VideoTrackRadioGroupOption[] {
    const numbers = this.#getTrackNumbers(tracks);
    const labels = tracks.map((track) => this.getTrackLabel(track));
    const names = labels.map((label, index) => translateText(label, translator, { number: numbers[index]! }));

    return tracks.map((track, index) => {
      const name = names[index]!;
      const isDuplicate = names.indexOf(name) !== names.lastIndexOf(name);

      return {
        value: track.id,
        label: labels[index]!,
        labelParams: { number: numbers[index]! },
        ...(isDuplicate && { ariaLabel: trackPositionText, ariaLabelParams: { label: name, position: index + 1 } }),
        disabled: false,
      };
    });
  }
}

/** @internal */
export namespace VideoTrackRadioGroupCore {
  export type Props = VideoTrackRadioGroupProps;
  export type State = VideoTrackRadioGroupState;
}
