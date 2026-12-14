import { isUndefined } from '@videojs/utils/predicate';

import type { PlayaCatalog } from './playa-stats';
import type { PlayaCatalogTrack, PlayaSubscription } from './playa-summary';

const NONE = '—';
const UNKNOWN = 'Unknown';

/** The shape of `MediaDiagnostic` on videojs/video.js#9985, so its stats panel can list these rows. */
export interface PlayaDebugRow {
  id: string;
  label: string;
  value: string;
  copy?: boolean | undefined;
}

export interface PlayaDebugTable {
  columns: string[];
  rows: { id: string; cells: string[] }[];
}

export interface PlayaCatalogView {
  current: PlayaDebugRow[];
  tracks: PlayaDebugTable;
  subscriptions: PlayaDebugTable;
}

export function toPlayaCatalogView(catalog: PlayaCatalog | null): PlayaCatalogView {
  return {
    current: [
      { id: 'rendition', label: 'Rendition', value: catalog ? formatRendition(catalog) : UNKNOWN },
      { id: 'audio', label: 'Audio', value: catalog ? formatAudioTrack(catalog) : UNKNOWN },
    ],
    tracks: {
      columns: [
        'Name',
        'Packaging',
        'Role',
        'Render group',
        'Alt group',
        'Codec',
        'Bitrate',
        'Video',
        'Audio',
        'Lang',
        'Target latency',
      ],
      rows: (catalog?.tracks ?? []).map(toTrackRow),
    },
    subscriptions: {
      columns: ['Track', 'Media type', 'Request', 'Status', 'Error'],
      rows: (catalog?.subscriptions ?? []).map(toSubscriptionRow),
    },
  };
}

function toTrackRow(track: PlayaCatalogTrack) {
  const { name, packaging, role, renderGroup, altGroup, codec, bitrate, lang, targetLatency } = track;

  return {
    id: name,
    cells: [
      name,
      packaging,
      role ?? NONE,
      formatGroup(renderGroup),
      formatGroup(altGroup),
      codec ?? NONE,
      isUndefined(bitrate) ? NONE : formatBitrate(bitrate),
      formatVideo(track),
      formatAudio(track),
      lang ?? NONE,
      isUndefined(targetLatency) ? NONE : `${targetLatency} ms`,
    ],
  };
}

function toSubscriptionRow({ trackName, mediaType, requestId, status, errorCode, reason }: PlayaSubscription) {
  const error = errorCode && (reason ? `${errorCode}: ${reason}` : errorCode);

  return { id: `${status}-${requestId}`, cells: [trackName, mediaType, requestId, status, error || NONE] };
}

function formatGroup(group: number | undefined): string {
  return isUndefined(group) ? NONE : String(group);
}

function formatVideo({ width, height, framerate }: PlayaCatalogTrack): string {
  const size = !isUndefined(width) && !isUndefined(height) && `${width}×${height}`;
  const rate = !isUndefined(framerate) && `${framerate} fps`;

  return [size, rate].filter(Boolean).join(' @ ') || NONE;
}

function formatAudio({ samplerate, channelConfig }: PlayaCatalogTrack): string {
  const rate = !isUndefined(samplerate) && `${samplerate / 1000} kHz`;
  const channels = !isUndefined(channelConfig) && `${channelConfig} ch`;

  return [rate, channels].filter(Boolean).join(', ') || NONE;
}

function formatRendition({ levels, currentLevel, autoQuality }: PlayaCatalog): string {
  const level = levels[currentLevel];
  if (!level) return UNKNOWN;

  const { label, width, height, bitrate, codec } = level;

  return `${[label, `${width}×${height}`, formatBitrate(bitrate), codec].join(' · ')} (${autoQuality ? 'auto' : 'manual'})`;
}

function formatAudioTrack({ audioTracks, currentAudioTrack }: PlayaCatalog): string {
  const track = audioTracks[currentAudioTrack];
  if (!track) return UNKNOWN;

  return [track.label, track.language, track.codec].filter(Boolean).join(' · ');
}

// Mirrors the quality menu's private `formatBitrate` in `@videojs/core`.
function formatBitrate(bitrate: number): string {
  return bitrate >= 1_000_000 ? `${Math.round(bitrate / 100_000) / 10} Mbps` : `${Math.round(bitrate / 1000)} kbps`;
}
