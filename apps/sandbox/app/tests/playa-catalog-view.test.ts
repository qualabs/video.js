import { describe, expect, it } from 'vite-plus/test';

import { toPlayaCatalogView } from '../shared/openmoq/playa-catalog-view';
import type { PlayaCatalog } from '../shared/openmoq/playa-stats';

const LEVELS = [
  {
    index: 0,
    trackName: 'video-1080',
    label: '1080p',
    codec: 'avc1.640028',
    width: 1920,
    height: 1080,
    bitrate: 4.5e6,
  },
  { index: 1, trackName: 'video-360', label: '360p', codec: 'avc1.42e01e', width: 640, height: 360, bitrate: 600_000 },
];
const AUDIO_TRACKS = [
  { index: 0, trackName: 'audio-en', label: 'English', language: 'en', codec: 'mp4a.40.2' },
  { index: 1, trackName: 'audio-x', label: 'Audio 2', codec: 'opus' },
];
const CATALOG: PlayaCatalog = {
  tracks: [
    { name: 'video-1080', packaging: 'cmaf', role: 'video', renderGroup: 1, altGroup: 0, isLive: true },
    { name: 'audio-en', packaging: 'cmaf', isLive: true },
  ],
  subscriptions: [
    { trackName: 'video-1080', mediaType: 'video', requestId: '4', status: 'subscribed' },
    {
      trackName: 'audio-es',
      mediaType: 'audio',
      requestId: '6',
      status: 'failed',
      errorCode: '4',
      reason: 'Track does not exist',
    },
  ],
  levels: LEVELS,
  currentLevel: 0,
  autoQuality: true,
  audioTracks: AUDIO_TRACKS,
  currentAudioTrack: 0,
};

describe('toPlayaCatalogView', () => {
  it('lists the catalog tracks, with a placeholder for what they leave out', () => {
    const { tracks } = toPlayaCatalogView(CATALOG);

    expect(tracks.columns).toEqual(['Name', 'Packaging', 'Role', 'Render group', 'Alt group']);
    expect(tracks.rows).toEqual([
      { id: 'video-1080', cells: ['video-1080', 'cmaf', 'video', '1', '0'] },
      { id: 'audio-en', cells: ['audio-en', 'cmaf', '—', '—', '—'] },
    ]);
  });

  it('shows the code and reason of a refused subscription', () => {
    const { subscriptions } = toPlayaCatalogView(CATALOG);

    expect(subscriptions.rows).toEqual([
      { id: 'subscribed-4', cells: ['video-1080', 'video', '4', 'subscribed', '—'] },
      { id: 'failed-6', cells: ['audio-es', 'audio', '6', 'failed', '4: Track does not exist'] },
    ]);
  });

  it('shows the current rendition and whether quality is auto or manual', () => {
    expect(toPlayaCatalogView(CATALOG).current[0]).toEqual({
      id: 'rendition',
      label: 'Rendition',
      value: '1080p · 1920×1080 · 4.5 Mbps · avc1.640028 (auto)',
    });
    expect(toPlayaCatalogView({ ...CATALOG, currentLevel: 1, autoQuality: false }).current[0]?.value).toBe(
      '360p · 640×360 · 600 kbps · avc1.42e01e (manual)'
    );
  });

  it('shows the current audio track, without a language it lacks', () => {
    expect(toPlayaCatalogView(CATALOG).current[1]).toEqual({
      id: 'audio',
      label: 'Audio',
      value: 'English · en · mp4a.40.2',
    });
    expect(toPlayaCatalogView({ ...CATALOG, currentAudioTrack: 1 }).current[1]?.value).toBe('Audio 2 · opus');
  });

  it('shows an unknown rendition and audio track while Playa reports -1', () => {
    const { current } = toPlayaCatalogView({ ...CATALOG, currentLevel: -1, currentAudioTrack: -1 });

    expect(current.map(({ value }) => value)).toEqual(['Unknown', 'Unknown']);
  });

  it('is empty without a catalog, as after a source change', () => {
    const view = toPlayaCatalogView(null);

    expect(view.current.map(({ value }) => value)).toEqual(['Unknown', 'Unknown']);
    expect(view.tracks.rows).toEqual([]);
    expect(view.subscriptions.rows).toEqual([]);
  });

  it('follows an updated track list', () => {
    const updated = toPlayaCatalogView({
      ...CATALOG,
      tracks: [{ name: 'video-720', packaging: 'loc', role: 'video', isLive: true }],
    });

    expect(updated.tracks.rows).toEqual([{ id: 'video-720', cells: ['video-720', 'loc', 'video', '—', '—'] }]);
  });
});
