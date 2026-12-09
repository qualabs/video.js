import type { SupportReport } from '@openmoq/player';
import { describe, expect, it } from 'vite-plus/test';

import {
  type PlayaPlayer,
  type PlayaSession,
  toPlayaCatalogTracks,
  toPlayaInfo,
  toPlayaSession,
  toPlayaSubscription,
} from '../shared/openmoq/playa-summary';

const SUPPORT: SupportReport = {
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

const NO_SESSION: PlayaSession = { url: null, draft: null, state: null, close: null };

class TestPlaya {
  static version = '0.7.0';
  static checkSupport = () => SUPPORT;

  state = 'playing';
  activeMediaType = 'canvas';
  diagnosticSource = { readyState: 2, readyStateLabel: 'HAVE_MEDIA' };
}

describe('toPlayaInfo', () => {
  it('reads the facade, its class and its engine', () => {
    // SAFETY: `toPlayaInfo` reads only what `TestPlaya` defines.
    const player = new TestPlaya() as unknown as PlayaPlayer;

    expect(toPlayaInfo(player)).toEqual({
      version: '0.7.0',
      support: SUPPORT,
      state: 'playing',
      activeMediaType: 'canvas',
      readyState: 2,
      readyStateLabel: 'HAVE_MEDIA',
    });
  });
});

describe('toPlayaCatalogTracks', () => {
  it('keeps the summary fields and omits absent ones', () => {
    const tracks = toPlayaCatalogTracks([
      { name: 'video', packaging: 'loc', role: 'video', renderGroup: 1, isLive: true, codec: 'avc1.640028' },
      { name: 'audio', packaging: 'cmaf', isLive: false },
    ]);

    expect(tracks).toEqual([
      { name: 'video', packaging: 'loc', role: 'video', renderGroup: 1, isLive: true },
      { name: 'audio', packaging: 'cmaf', isLive: false },
    ]);
  });
});

describe('toPlayaSubscription', () => {
  it('turns a subscribed track into strings', () => {
    const subscription = toPlayaSubscription({
      type: 'track_subscribed',
      trackName: 'video',
      mediaType: 'video',
      requestId: 4n,
    });

    expect(subscription).toEqual({ trackName: 'video', mediaType: 'video', requestId: '4', status: 'subscribed' });
  });

  it('keeps the error code and reason of a failed subscription', () => {
    const subscription = toPlayaSubscription({
      type: 'track_subscribe_failed',
      trackName: 'audio',
      mediaType: 'audio',
      requestId: 6n,
      errorCode: 18_446_744_073_709_551_615n,
      reason: 'track does not exist',
    });

    expect(subscription).toEqual({
      trackName: 'audio',
      mediaType: 'audio',
      requestId: '6',
      status: 'failed',
      errorCode: '18446744073709551615',
      reason: 'track does not exist',
    });
  });
});

describe('toPlayaSession', () => {
  it('follows a session from connecting to closed', () => {
    const connecting = toPlayaSession(NO_SESSION, { type: 'session_connecting', url: 'https://relay.example/moq' });
    const established = toPlayaSession(connecting, { type: 'session_established', selectedVersion: 0n });
    const closed = toPlayaSession(established, { type: 'session_closed', error: 0, reason: 'bye' });

    expect(connecting).toEqual({ url: 'https://relay.example/moq', draft: null, state: 'connecting', close: null });
    expect(established).toEqual({ ...connecting, state: 'established' });
    expect(closed).toEqual({ ...connecting, state: 'closed', close: { code: 0, reason: 'bye' } });
  });

  it('omits what a close does not report', () => {
    const closed = toPlayaSession(NO_SESSION, { type: 'session_closed' });

    expect(closed.close).toEqual({});
  });

  it('starts over on a new connection', () => {
    const closed = toPlayaSession(NO_SESSION, { type: 'session_closed', reason: 'bye' });
    const connecting = toPlayaSession(closed, { type: 'session_connecting', url: 'https://relay.example/other' });

    expect(connecting).toEqual({ url: 'https://relay.example/other', draft: null, state: 'connecting', close: null });
  });
});
