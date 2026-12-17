import { definePlayerFeature } from '@videojs/core';
import { createSelector } from '@videojs/store';

import { bindPlayaEngine, hasPlayaEngine } from './playa-engine';
import {
  appendEvent,
  type EngineEventMap,
  engineEventDetails,
  type FacadeEventMap,
  facadeEventDetails,
  type PlayaEvent,
  type PlayaEventDetails,
} from './playa-event-summary';
import type { PlayaPlayer } from './playa-summary';

export interface PlayaEventsState {
  playaEvents: PlayaEvent[];
}

/** @internal */
export const playaEventsFeature = definePlayerFeature({
  name: 'playaEvents',
  state: (): PlayaEventsState => ({ playaEvents: [] }),

  attach({ target, signal, set }) {
    const { media } = target;
    if (!hasPlayaEngine(media)) return;

    const observe = (player: PlayaPlayer, engineSignal: AbortSignal) => {
      const source = player.diagnosticSource;
      // `stats` builds a full snapshot, so a late bind reads the engine's load start from it once. `sessionAgeMs` is
      // also 0 in the load start's first millisecond; `ttffBreakdown` is set exactly from the load start on.
      const { sessionAgeMs, ttffBreakdown } = source.stats;
      let loadStart = ttffBreakdown === null ? null : Date.now() - sessionAgeMs;
      let events: PlayaEvent[] = [];
      let id = 0;
      let catchingUp = false;

      // A failed load drops the engine without an event and Playa's teardown still emits, so only the current engine
      // writes: the rows of the failure stay until the next source.
      const record = (eventSource: PlayaEvent['source'], type: string, details: PlayaEventDetails) => {
        if (media.engine !== player) return;

        id += 1;
        events = appendEvent(events, {
          id,
          time: loadStart === null ? 0 : Date.now() - loadStart,
          source: eventSource,
          type,
          details,
        });
        set({ playaEvents: events });
      };

      // Playa emits `catch_up_changed` on every rate step; the log keeps when a catch-up starts and ends.
      const isCatchUpStep = (event: EngineEventMap[keyof EngineEventMap]) => {
        if (event.type !== 'catch_up_changed') return false;

        const step = event.active === catchingUp;

        catchingUp = event.active;
        return step;
      };

      // Playa's `emit` stops at the first listener that throws, so the summaries must not throw.
      const onFacade = <Type extends keyof FacadeEventMap>(type: Type) =>
        player.on(type, (event) => record('facade', type, facadeEventDetails[type](event)));

      const onEngine = <Type extends keyof EngineEventMap>(type: Type) =>
        source.on(type, (event) => {
          // Playa records its load start, the origin of `sessionAgeMs`, just before its first `session_connecting`.
          if (event.type === 'session_connecting') loadStart ??= Date.now();

          if (isCatchUpStep(event)) return;

          record('engine', type, engineEventDetails[type](event));
        });

      // SAFETY: `facadeEventDetails` has a key per logged facade event, and only those.
      const facadeEvents = Object.keys(facadeEventDetails) as (keyof FacadeEventMap)[];
      // SAFETY: `engineEventDetails` has a key per logged engine event, and only those.
      const engineEvents = Object.keys(engineEventDetails) as (keyof EngineEventMap)[];

      const unsubscribes = [...facadeEvents.map(onFacade), ...engineEvents.map(onEngine)];

      engineSignal.addEventListener('abort', () => unsubscribes.forEach((unsubscribe) => unsubscribe()), {
        once: true,
      });
    };

    bindPlayaEngine({ media, signal, reset: () => set({ playaEvents: [] }), observe });
  },
});

export const selectPlayaEvents = createSelector(playaEventsFeature);
