import type { PlayerStats, SupportReport, TTFFBreakdown } from '@openmoq/player';
import { OpenMoqAdapter } from '@videojs/openmoq-video';

export const SUPPORT: SupportReport = {
  supported: true,
  webTransport: true,
  webSocket: true,
  videoDecoder: true,
  audioDecoder: true,
  mediaSource: true,
  canvas: true,
  offscreenCanvas: true,
  audioContext: true,
  isSecureContext: true,
  transport: 'webtransport',
  decoder: 'webcodecs',
};
export const URL = 'https://relay.example/moq';
export const LEVEL = {
  index: 0,
  trackName: 'video',
  label: '720p',
  codec: 'avc1.640028',
  width: 1280,
  height: 720,
  bitrate: 1e6,
};
export const AUDIO_TRACK = { index: 0, trackName: 'audio', label: 'English', language: 'en', codec: 'opus' };
export const VIDEO_TRACK = { name: 'video', packaging: 'loc', role: 'video', isLive: true, codec: 'avc1.640028' };
export const TTFF_BREAKDOWN: TTFFBreakdown = {
  loadCalledMs: 0,
  transportConnectedMs: null,
  setupCompleteMs: null,
  catalogReceivedMs: null,
  firstObjectReceivedMs: null,
  decoderConfiguredMs: null,
  firstFrameRenderedMs: null,
};

type Handler = (data: never) => void;

/** Records each listener, so a test can emit Playa's events and count the ones still live. */
class TestEmitter {
  readonly handlers = new Map<string, Set<Handler>>();

  on(event: string, handler: Handler): () => void {
    const handlers = this.handlers.get(event) ?? new Set();

    handlers.add(handler);
    this.handlers.set(event, handlers);

    return () => handlers.delete(handler);
  }

  emit(event: string, data: unknown = {}): void {
    for (const handler of this.handlers.get(event) ?? []) {
      // SAFETY: tests emit each event with the payload Playa sends with it.
      handler(data as never);
    }
  }

  get listenerCount(): number {
    return [...this.handlers.values()].reduce((count, handlers) => count + handlers.size, 0);
  }
}

/** Stands for the engine's `MoqtConnection`, which a store must never hold. */
class TestConnection {
  draftVersion = 16;
  transportInfo = { kind: 'webtransport', protocol: 'moqt-16' };

  close(): void {
    this.draftVersion = 0;
  }
}

export const CONNECTION = new TestConnection();

export function activeSubscription(name: string, mediaType: 'video' | 'audio', requestId: bigint) {
  return { connection: CONNECTION, requestId, trackAlias: null, namespace: ['live'], name, mediaType };
}

class TestDiagnosticSource extends TestEmitter {
  readyState = 0;
  readyStateLabel = 'HAVE_NOTHING';
  stats: Pick<PlayerStats, 'sessionAgeMs' | 'ttffBreakdown' | 'framesDecoded' | 'videoPlaybackQuality'> = {
    sessionAgeMs: 0,
    ttffBreakdown: null,
    framesDecoded: 30,
    videoPlaybackQuality: null,
  };
  connections: { connection: TestConnection }[] = [];
  subscriptions: ReturnType<typeof activeSubscription>[] = [];

  diagnosticSnapshot() {
    return { connections: this.connections, subscriptions: this.subscriptions };
  }
}

export class TestPlaya extends TestEmitter {
  static version = '0.7.0';
  static checkSupport = () => SUPPORT;

  state = 'loading';
  activeMediaType: 'video' | 'canvas' | null = null;
  levels = [LEVEL];
  currentLevel = -1;
  autoQuality = true;
  audioTracks = [AUDIO_TRACK];
  currentAudioTrack = -1;
  videoGroups = [{ altGroup: 1, tracks: [VIDEO_TRACK] }];
  diagnosticSource = new TestDiagnosticSource();
}

export class TestMedia extends EventTarget {
  static readonly engineName = OpenMoqAdapter.engineName;

  engine: TestPlaya | null = null;
  source = { url: URL, namespace: 'live' };

  /** Mirrors the adapter's source change: `emptied` with no engine, then `loadstart` with the new one. */
  replace(engine: TestPlaya | null): void {
    this.engine = null;
    this.dispatchEvent(new Event('emptied'));
    this.engine = engine;

    if (engine) this.dispatchEvent(new Event('loadstart'));
  }
}

export class HlsMedia extends TestMedia {
  static override readonly engineName = 'hlsjs';
}
