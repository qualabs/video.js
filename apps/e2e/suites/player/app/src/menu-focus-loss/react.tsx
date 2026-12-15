import './fake-audio-tracks';
import { Video, VideoPlayer, VideoSkin } from '@videojs/react/video';

import '@videojs/react/video/skin.css';
import { createRoot } from 'react-dom/client';

import { MEDIA } from '../resources';
import { mountControls } from './controls';

createRoot(document.getElementById('root')!).render(
  <VideoPlayer>
    <VideoSkin style={{ maxWidth: 800, aspectRatio: '16/9' }}>
      <Video src={MEDIA.mp4.url} playsInline crossOrigin="anonymous" muted />
    </VideoSkin>
  </VideoPlayer>
);

mountControls(document.getElementById('controls')!);
