// Imported before the skin and the media, which look for their player only once, when they connect.
import { playaStatsFeature } from '@app/shared/openmoq/playa-stats';
import { createPlayer } from '@videojs/html';
import { liveVideoFeatures } from '@videojs/html/live-video';

const { PlayerElement } = createPlayer({ features: [...liveVideoFeatures, playaStatsFeature] });

export type OpenMoqVideoPlayerElement = InstanceType<typeof PlayerElement>;

customElements.define('openmoq-video-player', PlayerElement);
