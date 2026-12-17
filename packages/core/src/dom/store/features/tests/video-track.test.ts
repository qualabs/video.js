import type { VideoTrackLike } from '@videojs/media';
import { createStore } from '@videojs/store';
import { describe, expect, it } from 'vite-plus/test';

import type { PlayerTarget } from '../../../player';
import { videoTrackFeature } from '../shared';

class TestVideoTrackList extends EventTarget {
  tracks: VideoTrackLike[];

  constructor(tracks: VideoTrackLike[]) {
    super();
    this.tracks = tracks;
  }

  [Symbol.iterator](): Iterator<VideoTrackLike> {
    return this.tracks.values();
  }

  get length(): number {
    return this.tracks.length;
  }
}

class TestMedia extends EventTarget {
  videoTracks: TestVideoTrackList | undefined = undefined;

  constructor(tracks?: VideoTrackLike[]) {
    super();

    if (tracks) this.videoTracks = new TestVideoTrackList(tracks);
  }

  async play() {}
}

function createTrack(overrides: Partial<VideoTrackLike>): VideoTrackLike {
  return {
    id: undefined,
    kind: undefined,
    label: '',
    language: '',
    selected: false,
    addRendition: () => ({ id: undefined, selected: false }) as ReturnType<VideoTrackLike['addRendition']>,
    removeRendition: () => {},
    ...overrides,
  };
}

function createMedia(tracks: VideoTrackLike[]): PlayerTarget['media'] {
  return new TestMedia(tracks) as unknown as PlayerTarget['media'];
}

function getTracks(media: PlayerTarget['media']): VideoTrackLike[] {
  return [...((media as unknown as TestMedia).videoTracks as TestVideoTrackList)];
}

describe('videoTrackFeature', () => {
  it('syncs video tracks on attach', () => {
    const media = createMedia([
      createTrack({ id: 'front', kind: 'main', label: 'Front', selected: true }),
      createTrack({ id: 'side', kind: 'alternative', label: 'Side' }),
    ]);
    const store = createStore<PlayerTarget>()(videoTrackFeature);

    store.attach({ media, container: null });

    expect(store.state.videoTrackList).toEqual([
      { id: 'front', number: 1, kind: 'main', label: 'Front', language: '', selected: true },
      { id: 'side', number: 2, kind: 'alternative', label: 'Side', language: '', selected: false },
    ]);
  });

  it('syncs video tracks after loadstart', () => {
    const media = new TestMedia() as unknown as PlayerTarget['media'];
    const store = createStore<PlayerTarget>()(videoTrackFeature);

    store.attach({ media, container: null });

    expect(store.state.videoTrackList).toEqual([]);

    const list = new TestVideoTrackList([createTrack({ id: 'front', label: 'Front', selected: true })]);

    (media as unknown as TestMedia).videoTracks = list;
    media.dispatchEvent(new Event('loadstart'));

    expect(store.state.videoTrackList).toEqual([
      { id: 'front', number: 1, label: 'Front', language: '', selected: true },
    ]);

    list.tracks.push(createTrack({ id: 'side', label: 'Side' }));
    list.dispatchEvent(new Event('addtrack'));

    expect(store.state.videoTrackList).toEqual([
      { id: 'front', number: 1, label: 'Front', language: '', selected: true },
      { id: 'side', number: 2, label: 'Side', language: '', selected: false },
    ]);
  });

  it('resyncs on video track change', () => {
    const media = createMedia([createTrack({ id: 'front', selected: true }), createTrack({ id: 'side' })]);
    const store = createStore<PlayerTarget>()(videoTrackFeature);

    store.attach({ media, container: null });

    const [front, side] = getTracks(media);

    front!.selected = false;
    side!.selected = true;
    (media as unknown as TestMedia).videoTracks!.dispatchEvent(new Event('change'));

    expect(store.state.videoTrackList.map((track) => track.selected)).toEqual([false, true]);
  });

  it('resyncs when a track is removed', () => {
    const media = createMedia([createTrack({ id: 'front', selected: true }), createTrack({ id: 'side' })]);
    const store = createStore<PlayerTarget>()(videoTrackFeature);

    store.attach({ media, container: null });

    const list = (media as unknown as TestMedia).videoTracks!;

    list.tracks.pop();
    list.dispatchEvent(new Event('removetrack'));

    expect(store.state.videoTrackList.map((track) => track.id)).toEqual(['front']);
  });

  it('selects a video track exclusively, target first', () => {
    const writes: string[] = [];
    const createLoggedTrack = (id: string, selected: boolean): VideoTrackLike => {
      const track = createTrack({ id });
      let value = selected;

      Object.defineProperty(track, 'selected', {
        get: () => value,
        set: (next: boolean) => {
          writes.push(`${id}=${next}`);
          value = next;
        },
      });

      return track;
    };
    const media = createMedia([createLoggedTrack('front', true), createLoggedTrack('side', false)]);
    const store = createStore<PlayerTarget>()(videoTrackFeature);

    store.attach({ media, container: null });

    store.state.selectVideoTrack('side');

    expect(writes).toEqual(['side=true', 'front=false']);
    expect(getTracks(media).map((track) => track.selected)).toEqual([false, true]);
  });

  it('assigns ids to tracks without a media id', () => {
    const media = createMedia([
      createTrack({ label: 'Front', selected: true }),
      createTrack({ id: 'side', label: 'Side' }),
      createTrack({ label: 'Top' }),
    ]);
    const store = createStore<PlayerTarget>()(videoTrackFeature);

    store.attach({ media, container: null });

    expect(store.state.videoTrackList.map((track) => track.id)).toEqual(['vjs-0', 'side', 'vjs-1']);
  });

  it('keeps assigned ids when an earlier track is removed', () => {
    const media = createMedia([createTrack({ selected: true }), createTrack({}), createTrack({})]);
    const store = createStore<PlayerTarget>()(videoTrackFeature);

    store.attach({ media, container: null });

    const list = (media as unknown as TestMedia).videoTracks!;

    list.tracks.shift();
    list.dispatchEvent(new Event('removetrack'));

    expect(store.state.videoTrackList.map((track) => track.id)).toEqual(['vjs-1', 'vjs-2']);

    store.state.selectVideoTrack('vjs-2');

    expect(getTracks(media).map((track) => track.selected)).toEqual([false, true]);
  });

  it('restarts assigned ids on loadstart', () => {
    const media = createMedia([createTrack({ selected: true }), createTrack({})]);
    const store = createStore<PlayerTarget>()(videoTrackFeature);

    store.attach({ media, container: null });

    (media as unknown as TestMedia).videoTracks = new TestVideoTrackList([createTrack({ selected: true })]);
    media.dispatchEvent(new Event('loadstart'));

    expect(store.state.videoTrackList.map((track) => track.id)).toEqual(['vjs-0']);
  });

  it('keeps assigned ids apart from numeric media ids', () => {
    const media = createMedia([createTrack({ selected: true }), createTrack({ id: '1' }), createTrack({})]);
    const store = createStore<PlayerTarget>()(videoTrackFeature);

    store.attach({ media, container: null });

    expect(store.state.videoTrackList.map((track) => track.id)).toEqual(['vjs-0', '1', 'vjs-1']);

    store.state.selectVideoTrack('1');

    expect(getTracks(media).map((track) => track.selected)).toEqual([false, true, false]);
  });

  it('keeps track numbers while the source is loaded', () => {
    const media = createMedia([createTrack({ id: 'a', selected: true }), createTrack({ id: 'b' }), createTrack({})]);
    const store = createStore<PlayerTarget>()(videoTrackFeature);

    store.attach({ media, container: null });

    const list = (media as unknown as TestMedia).videoTracks!;
    const [first] = list.tracks.splice(0, 1);

    list.dispatchEvent(new Event('removetrack'));
    list.tracks.push(createTrack({ id: 'd' }), first!);
    list.dispatchEvent(new Event('addtrack'));

    expect(store.state.videoTrackList.map(({ id, number }) => ({ id, number }))).toEqual([
      { id: 'b', number: 2 },
      { id: 'vjs-0', number: 3 },
      { id: 'd', number: 4 },
      { id: 'a', number: 1 },
    ]);
  });

  it('restarts track numbers on loadstart when ids repeat across sources', () => {
    const media = createMedia([
      createTrack({ id: 'cam1', selected: true }),
      createTrack({ id: 'cam2' }),
      createTrack({ id: 'cam3' }),
    ]);
    const store = createStore<PlayerTarget>()(videoTrackFeature);

    store.attach({ media, container: null });

    (media as unknown as TestMedia).videoTracks = new TestVideoTrackList([
      createTrack({ id: 'cam3', selected: true }),
      createTrack({ id: 'cam4' }),
    ]);
    media.dispatchEvent(new Event('loadstart'));

    expect(store.state.videoTrackList.map(({ id, number }) => ({ id, number }))).toEqual([
      { id: 'cam3', number: 1 },
      { id: 'cam4', number: 2 },
    ]);
  });

  it('ignores unknown video track values', () => {
    const media = createMedia([createTrack({ id: 'front', selected: true })]);
    const store = createStore<PlayerTarget>()(videoTrackFeature);

    store.attach({ media, container: null });

    store.state.selectVideoTrack('missing');

    expect(getTracks(media).map((track) => track.selected)).toEqual([true]);
  });
});
