import { safeDefine } from '../../registration/safe-define';
import { VideoTrackRadioGroupElement } from '../../ui/video-track-radio-group/element';

safeDefine(VideoTrackRadioGroupElement);

declare global {
  interface HTMLElementTagNameMap {
    [VideoTrackRadioGroupElement.tagName]: VideoTrackRadioGroupElement;
  }
}
