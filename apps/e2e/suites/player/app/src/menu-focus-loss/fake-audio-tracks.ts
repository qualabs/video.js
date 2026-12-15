/**
 * Gives every `HTMLMediaElement` a scriptable `audioTracks` list, so a page can add and remove tracks while a menu is
 * open. Chromium has no native `audioTracks`. Import before the player.
 */

class FakeAudioTrack {
  enabled = false;
  kind = 'main';
  language = 'en';

  constructor(
    readonly id: string,
    readonly label: string
  ) {}
}

class FakeAudioTrackList extends EventTarget {
  #tracks: FakeAudioTrack[] = [];

  get length(): number {
    return this.#tracks.length;
  }

  [Symbol.iterator](): Iterator<FakeAudioTrack> {
    return this.#tracks[Symbol.iterator]();
  }

  getTrackById(id: string): FakeAudioTrack | null {
    return this.#tracks.find((track) => track.id === id) ?? null;
  }

  add(track: FakeAudioTrack): void {
    this.#tracks.push(track);
    queueMicrotask(() => this.dispatchEvent(Object.assign(new Event('addtrack'), { track })));
  }

  remove(track: FakeAudioTrack): void {
    this.#tracks = this.#tracks.filter((t) => t !== track);
    queueMicrotask(() => this.dispatchEvent(Object.assign(new Event('removetrack'), { track })));
  }
}

declare global {
  interface Window {
    /** Replace the audio tracks with one per label; the first is enabled. */
    setAudioTracks(labels: string[]): void;
    removeAudioTrackAt(index: number): void;
  }
}

const lists = new WeakMap<HTMLMediaElement, FakeAudioTrackList>();

function getListFor(media: HTMLMediaElement): FakeAudioTrackList {
  let list = lists.get(media);

  if (!list) lists.set(media, (list = new FakeAudioTrackList()));

  return list;
}

Object.defineProperty(HTMLMediaElement.prototype, 'audioTracks', {
  configurable: true,
  get(this: HTMLMediaElement) {
    return getListFor(this);
  },
});

let nextId = 0;

function getList(): FakeAudioTrackList {
  const media = document.querySelector('video');
  if (!media) throw new Error('No video element on the page');

  return getListFor(media);
}

window.setAudioTracks = (labels) => {
  const list = getList();

  for (const track of [...list]) list.remove(track);

  labels.forEach((label, index) => {
    const track = new FakeAudioTrack(`a${nextId++}`, label);

    track.enabled = index === 0;
    list.add(track);
  });
};

window.removeAudioTrackAt = (index) => {
  const list = getList();
  const track = [...list][index];

  if (track) list.remove(track);
};

export {};
