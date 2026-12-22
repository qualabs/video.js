import { describe, expect, it } from 'vite-plus/test';

import { liveVideoFeatures, videoFeatures } from '../presets';
import { audioTrackFeature, playbackRateFeature, qualityFeature, videoTrackFeature } from '../shared';

describe('liveVideoFeatures', () => {
  it('includes quality and audio-track selection but not playback rate', () => {
    expect(liveVideoFeatures).toContain(qualityFeature);
    expect(liveVideoFeatures).toContain(audioTrackFeature);
    expect(liveVideoFeatures).not.toContain(playbackRateFeature);
  });

  it('leaves video track selection opt-in', () => {
    expect(liveVideoFeatures).not.toContain(videoTrackFeature);
  });
});

describe('videoFeatures', () => {
  it('leaves video track selection opt-in', () => {
    expect(videoFeatures).not.toContain(videoTrackFeature);
  });
});
