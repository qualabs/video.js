import type { StateAttrMap } from '../types';
import type { VideoTrackRadioGroupState } from './core';

/** @internal */
export const VideoTrackRadioGroupDataAttrs = {
  /** Current video track value. */
  value: 'data-video-track',
  /** Present when video track selection is disabled. */
  disabled: 'data-disabled',
  /** Present when video track selection is unavailable. */
  hidden: 'data-hidden',
  /** Indicates video track availability (`available` or `unavailable`). */
  availability: 'data-availability',
} as const satisfies StateAttrMap<VideoTrackRadioGroupState>;
