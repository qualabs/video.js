import type { MediaVideoTrack, MediaVideoTrackState, VideoTrackLike, VideoTrackListLike } from '@videojs/media';
import { isMediaVideoTrackCapable } from '@videojs/media';
import { listen } from '@videojs/utils/events';
import { isUndefined } from '@videojs/utils/predicate';

import { definePlayerFeature } from '../../feature';

interface SourceTracks {
  readonly ids: WeakMap<VideoTrackLike, string>;
  readonly numbers: Map<string, number>;
  nextId: number;
}

/**
 * Per media, the ids given to tracks the media leaves without one and the number of each track id. Ids are keyed by
 * track object, so a track keeps its id when an earlier track is removed. Dropped on `loadstart`, so ids and numbers
 * restart with each source. The id prefix keeps assigned ids apart from numeric engine ids.
 */
const sourceTracks = new WeakMap<object, SourceTracks>();

function getSourceTracks(media: object): SourceTracks {
  let tracks = sourceTracks.get(media);

  if (!tracks) {
    tracks = { ids: new WeakMap(), numbers: new Map(), nextId: 0 };
    sourceTracks.set(media, tracks);
  }

  return tracks;
}

function getTrackValue(media: object, track: VideoTrackLike): string {
  if (track.id) return track.id;

  const tracks = getSourceTracks(media);
  let id = tracks.ids.get(track);

  if (isUndefined(id)) {
    id = `vjs-${tracks.nextId++}`;
    tracks.ids.set(track, id);
  }

  return id;
}

function getTrackNumber(media: object, id: string): number {
  const { numbers } = getSourceTracks(media);
  let number = numbers.get(id);

  if (isUndefined(number)) {
    number = numbers.size + 1;
    numbers.set(id, number);
  }

  return number;
}

function toMediaTrack(media: object, track: VideoTrackLike): MediaVideoTrack {
  const id = getTrackValue(media, track);

  return {
    id,
    number: getTrackNumber(media, id),
    ...(track.kind !== undefined && { kind: track.kind }),
    label: track.label,
    language: track.language,
    selected: track.selected,
  };
}

/** @internal */
export const videoTrackFeature = definePlayerFeature({
  name: 'videoTrack',
  state: ({ target }): MediaVideoTrackState => ({
    videoTrackList: [],
    selectVideoTrack(value: string) {
      const { media } = target();
      if (!isMediaVideoTrackCapable(media)) return;

      const tracks = [...media.videoTracks];
      const track = tracks.find((candidate) => getTrackValue(media, candidate) === value);
      if (!track) return;

      // `VideoTrackLike` does not promise exclusive selection, so deselect the rest after selecting the target. With
      // lists that keep one track selected, the others are already deselected and the choice fires a single `change`.
      track.selected = true;

      for (const candidate of tracks) {
        if (candidate !== track && candidate.selected) candidate.selected = false;
      }
    },
  }),

  attach({ target, signal, set }) {
    const { media } = target;
    let videoTracks: VideoTrackListLike | null = null;
    let cleanup: AbortController | null = null;

    const getVideoTracks = () => (isMediaVideoTrackCapable(media) ? media.videoTracks : null);
    const sync = (list = getVideoTracks()) => {
      set({ videoTrackList: list ? [...list].map((track) => toMediaTrack(media, track)) : [] });
    };

    const bind = () => {
      const nextVideoTracks = getVideoTracks();

      if (nextVideoTracks === videoTracks) {
        sync(nextVideoTracks);
        return;
      }

      cleanup?.abort();
      cleanup = new AbortController();
      videoTracks = nextVideoTracks;

      if (videoTracks) {
        listen(videoTracks, 'addtrack', () => sync(videoTracks), { signal: cleanup.signal });
        listen(videoTracks, 'removetrack', () => sync(videoTracks), { signal: cleanup.signal });
        listen(videoTracks, 'change', () => sync(videoTracks), { signal: cleanup.signal });
      }

      sync(videoTracks);
    };

    bind();

    listen(
      media,
      'loadstart',
      () => {
        sourceTracks.delete(media);
        bind();
      },
      { signal }
    );
    signal.addEventListener('abort', () => cleanup?.abort(), { once: true });
  },
});
