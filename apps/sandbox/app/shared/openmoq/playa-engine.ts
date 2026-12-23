import type { Media } from '@videojs/media';
import { getMediaEngineName } from '@videojs/media/dom';
import { OpenMoqAdapter } from '@videojs/openmoq-video';
import { listen } from '@videojs/utils/events';

import type { PlayaPlayer } from './playa-summary';

export interface PlayaMedia {
  readonly engine: PlayaPlayer | null;
  readonly source: OpenMoqAdapter['source'];
}

export interface PlayaEngineBinding {
  media: Media & PlayaMedia;
  signal: AbortSignal;
  reset: () => void;
  observe: (player: PlayaPlayer, engineSignal: AbortSignal) => void;
}

export function hasPlayaEngine(media: Media): media is Media & PlayaMedia {
  return getMediaEngineName(media) === OpenMoqAdapter.engineName;
}

export function bindPlayaEngine({ media, signal, reset, observe }: PlayaEngineBinding): void {
  let engine: PlayaPlayer | null = null;
  let cleanup: AbortController | null = null;

  // The adapter builds a new Playa player per source and reports it as `engine` from `loadstart`.
  const bind = () => {
    const next = media.engine;
    if (next === engine) return;

    cleanup?.abort();
    cleanup = new AbortController();
    engine = next;

    reset();

    if (engine) observe(engine, cleanup.signal);
  };

  bind();

  listen(media, 'loadstart', bind, { signal });
  listen(media, 'emptied', bind, { signal });
  signal.addEventListener('abort', () => cleanup?.abort(), { once: true });
}
