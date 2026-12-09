import { definePlayerFeature } from '@videojs/core';
import type { Media } from '@videojs/media';
import { listen } from '@videojs/utils/events';

import {
  appendSample,
  type CatalogEvent,
  type PlayaCatalogTrack,
  type PlayaInfo,
  type PlayaPlayer,
  type PlayaSession,
  type PlayaStatsSample,
  type PlayaSubscription,
  type SessionEvent,
  type SubscriptionEvent,
  toPlayaCatalogTracks,
  toPlayaInfo,
  toPlayaSession,
  toPlayaStatsSample,
  toPlayaSubscription,
} from './playa-summary';

const PLAYA_STATS_INTERVAL = 1_000;

export interface PlayaCatalog {
  tracks: PlayaCatalogTrack[];
  subscriptions: PlayaSubscription[];
  levels: PlayaPlayer['levels'][number][];
  currentLevel: number;
  autoQuality: boolean;
  audioTracks: PlayaPlayer['audioTracks'][number][];
  currentAudioTrack: number;
}

export interface PlayaStats {
  latest: PlayaStatsSample | null;
  history: PlayaStatsSample[];
}

export interface PlayaStatsState {
  playaInfo: PlayaInfo | null;
  playaCatalog: PlayaCatalog | null;
  playaSession: PlayaSession;
  playaStats: PlayaStats;
}

interface PlayaMedia {
  readonly engine: PlayaPlayer | null;
}

function hasPlayaEngine(media: Media): media is Media & PlayaMedia {
  return 'engine' in media;
}

function createPlayaStatsState(): PlayaStatsState {
  return {
    playaInfo: null,
    playaCatalog: null,
    playaSession: { url: null, draft: null, state: null, close: null },
    playaStats: { latest: null, history: [] },
  };
}

function readSelection(player: PlayaPlayer): Omit<PlayaCatalog, 'tracks' | 'subscriptions'> {
  return {
    levels: player.levels.map((level) => ({ ...level })),
    currentLevel: player.currentLevel,
    autoQuality: player.autoQuality,
    audioTracks: player.audioTracks.map((track) => ({ ...track })),
    currentAudioTrack: player.currentAudioTrack,
  };
}

/** @internal */
export const playaStatsFeature = definePlayerFeature({
  name: 'playaStats',
  state: createPlayaStatsState,

  attach({ target, signal, set }) {
    const { media } = target;
    if (!hasPlayaEngine(media)) return;

    let engine: PlayaPlayer | null = null;
    let cleanup: AbortController | null = null;

    const observe = (player: PlayaPlayer, engineSignal: AbortSignal) => {
      const source = player.diagnosticSource;
      // Playa 0.7.0 has no catalog getter, so a late bind sees the video tracks until the next catalog update.
      let catalog: PlayaCatalog = {
        tracks: toPlayaCatalogTracks(player.videoGroups.flatMap((group) => group.tracks)),
        subscriptions: [],
        ...readSelection(player),
      };
      let session = createPlayaStatsState().playaSession;
      let history: PlayaStatsSample[] = [];

      // A failed load drops the engine without an event and Playa's teardown still emits, so only the current engine
      // writes: the data from the failure stays until the next source.
      const update = (patch: Partial<PlayaStatsState>) => {
        if (media.engine === player) set(patch);
      };

      const syncInfo = () => update({ playaInfo: toPlayaInfo(player) });

      const syncCatalog = (patch: Partial<PlayaCatalog>) => {
        catalog = { ...catalog, ...patch };
        update({ playaCatalog: catalog });
      };

      const syncSelection = () => syncCatalog(readSelection(player));

      const syncTracks = (event: CatalogEvent) => syncCatalog({ tracks: toPlayaCatalogTracks(event.catalog.tracks) });

      const syncSubscription = (event: SubscriptionEvent) => {
        const subscription = toPlayaSubscription(event);
        const others = catalog.subscriptions.filter(({ trackName }) => trackName !== subscription.trackName);

        syncCatalog({ subscriptions: [...others, subscription] });
      };

      const syncSession = (event: SessionEvent) => {
        session = toPlayaSession(session, event);
        update({ playaSession: session });
      };

      const unsubscribes = [
        player.on('ready', () => {
          syncInfo();
          syncSelection();
        }),
        player.on('statechange', syncInfo),
        player.on('levelsloaded', syncSelection),
        player.on('qualitychange', syncSelection),
        player.on('audiochange', syncSelection),
        source.on('catalog_received', syncTracks),
        source.on('catalog_updated', syncTracks),
        source.on('track_subscribed', syncSubscription),
        source.on('track_subscribe_failed', syncSubscription),
        source.on('session_connecting', syncSession),
        source.on('session_established', syncSession),
        source.on('session_closed', syncSession),
      ];

      // `readyState` has no event, so info is refreshed with each sample.
      const sample = () => {
        if (media.engine !== player) {
          clearInterval(interval);
          return;
        }

        const latest = toPlayaStatsSample(source.stats, player.activeMediaType);

        history = appendSample(history, latest);
        set({ playaInfo: toPlayaInfo(player), playaStats: { latest, history } });
      };

      const interval = setInterval(sample, PLAYA_STATS_INTERVAL);

      engineSignal.addEventListener(
        'abort',
        () => {
          clearInterval(interval);
          unsubscribes.forEach((unsubscribe) => unsubscribe());
        },
        { once: true }
      );

      syncInfo();
      update({ playaCatalog: catalog });
    };

    // The adapter builds a new Playa player per source and reports it as `engine` from `loadstart`.
    const bind = () => {
      const next = media.engine;
      if (next === engine) return;

      cleanup?.abort();
      cleanup = new AbortController();
      engine = next;

      set(createPlayaStatsState());

      if (engine) observe(engine, cleanup.signal);
    };

    bind();

    listen(media, 'loadstart', bind, { signal });
    listen(media, 'emptied', bind, { signal });
    signal.addEventListener('abort', () => cleanup?.abort(), { once: true });
  },
});
