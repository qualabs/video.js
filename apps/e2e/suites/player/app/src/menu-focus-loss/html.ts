import './fake-audio-tracks';
import '@videojs/html/video/player';
import '@videojs/html/video/skin';
import { MEDIA } from '../resources';
import { mountControls } from './controls';

document.getElementById('root')!.innerHTML = `
  <video-player>
    <video-skin style="max-width: 800px; aspect-ratio: 16/9">
      <video src="${MEDIA.mp4.url}" playsinline crossorigin="anonymous" muted></video>
    </video-skin>
  </video-player>
`;

mountControls(document.getElementById('controls')!);
