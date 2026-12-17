import type { MediaVideoTrack, MediaVideoTrackState, VideoTrackLike, VideoTrackListLike } from '@videojs/media';
import { isMediaVideoTrackCapable } from '@videojs/media';
import { listen } from '@videojs/utils/events';
import { isUndefined } from '@videojs/utils/predicate';

import { definePlayerFeature } from '../../feature';

interface AssignedTrackIds {
  readonly ids: WeakMap<VideoTrackLike, string>;
  next: number;
}

/**
 * Ids given to tracks the media leaves without one, per media. Keyed by track object, so a track keeps its id when an
 * earlier track is removed. Dropped on `loadstart`, so numbering restarts with each source. The prefix keeps them apart
 * from numeric engine ids.
 */
const assignedTrackIds = new WeakMap<object, AssignedTrackIds>();

function getTrackValue(media: object, track: VideoTrackLike): string {
  if (track.id) return track.id;

  let assigned = assignedTrackIds.get(media);

  if (!assigned) {
    assigned = { ids: new WeakMap(), next: 0 };
    assignedTrackIds.set(media, assigned);
  }

  let id = assigned.ids.get(track);

  if (isUndefined(id)) {
    id = `vjs-${assigned.next++}`;
    assigned.ids.set(track, id);
  }

  return id;
}

function toMediaTrack(media: object, track: VideoTrackLike): MediaVideoTrack {
  return {
    id: getTrackValue(media, track),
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
        assignedTrackIds.delete(media);
        bind();
      },
      { signal }
    );
    signal.addEventListener('abort', () => cleanup?.abort(), { once: true });
  },
});
