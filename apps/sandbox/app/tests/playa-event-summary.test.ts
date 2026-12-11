import type { PlayerError } from '@openmoq/player';
import { describe, expect, it } from 'vite-plus/test';

import {
  appendEvent,
  type EngineEventMap,
  engineEventDetails,
  type FacadeEventMap,
  facadeEventDetails,
  PLAYA_EVENTS_LIMIT,
  type PlayaEvent,
  type PlayaEventDetails,
  toErrorDetails,
  toRecoveryActionDetails,
} from '../shared/openmoq/playa-event-summary';
import { AUDIO_TRACK, LEVEL, URL } from './playa-fakes';

const ERROR: PlayerError = {
  severity: 'degraded',
  source: 'decoder',
  code: 4352,
  message: 'Track switch to "video-360" failed: boom',
  cause: new Error('boom'),
  timestampMs: 1_000,
  context: { newTrackName: 'video-360', requestId: 9n, nested: { groupId: 1n } },
};

const CATALOG: EngineEventMap['catalog_received']['catalog'] = {
  version: 1,
  tracks: [
    { name: 'video', packaging: 'loc', isLive: true },
    { name: 'audio', packaging: 'loc', isLive: true },
  ],
};

const VIEW = { id: 'v20', label: 'Main Camera', altGroup: 20, levels: [LEVEL] };
const PROGRAM = { id: 'p2', label: 'Program 2', renderGroup: 2, views: [VIEW], audioTracks: [AUDIO_TRACK] };

type Cases<EventMap> = { [Type in keyof EventMap]: [EventMap[Type], PlayaEventDetails] };

const FACADE_CASES: Cases<FacadeEventMap> = {
  statechange: [{ state: 'playing' }, { state: 'playing' }],
  audiochange: [{ track: AUDIO_TRACK }, { trackName: 'audio', label: 'English', language: 'en' }],
  audiochangefailed: [
    { trackId: 'es', message: 'no track' },
    { trackId: 'es', message: 'no track' },
  ],
  qualitychange: [
    { level: LEVEL, auto: true },
    { trackName: 'video', label: '720p', bitrate: 1e6, auto: true },
  ],
  programchange: [{ program: PROGRAM }, { programId: 'p2', label: 'Program 2' }],
  programchangefailed: [
    { programId: 'p2', message: 'busy' },
    { programId: 'p2', message: 'busy' },
  ],
  viewchange: [{ view: VIEW }, { viewId: 'v20', label: 'Main Camera' }],
  viewchangefailed: [
    { viewId: 'v21', message: 'busy' },
    { viewId: 'v21', message: 'busy' },
  ],
};

const ENGINE_CASES: Cases<EngineEventMap> = {
  session_connecting: [{ type: 'session_connecting', url: URL }, { url: URL }],
  session_established: [{ type: 'session_established', selectedVersion: 0n }, {}],
  session_goaway: [{ type: 'session_goaway' }, {}],
  session_migrated: [{ type: 'session_migrated' }, {}],
  session_closed: [{ type: 'session_closed' }, {}],
  request_goaway: [
    { type: 'request_goaway', requestId: 4n, newSessionUri: URL },
    { requestId: '4', newSessionUri: URL },
  ],
  catalog_received: [{ type: 'catalog_received', catalog: CATALOG }, { trackCount: 2 }],
  catalog_updated: [{ type: 'catalog_updated', catalog: CATALOG }, { trackCount: 2 }],
  track_subscribed: [
    { type: 'track_subscribed', trackName: 'video', mediaType: 'video', requestId: 2n },
    { trackName: 'video', mediaType: 'video', requestId: '2' },
  ],
  track_unsubscribed: [
    { type: 'track_unsubscribed', trackName: 'video', reason: 'track ended' },
    { trackName: 'video', reason: 'track ended' },
  ],
  track_subscribe_failed: [
    {
      type: 'track_subscribe_failed',
      trackName: 'video',
      mediaType: 'video',
      requestId: 6n,
      errorCode: 4n,
      reason: 'not found',
    },
    { trackName: 'video', mediaType: 'video', requestId: '6', errorCode: '4', reason: 'not found' },
  ],
  track_ended: [{ type: 'track_ended', mediaType: 'audio' }, { mediaType: 'audio' }],
  first_frame: [{ type: 'first_frame' }, {}],
  stall: [{ type: 'stall', durationMs: 250 }, { durationMs: 250 }],
  stall_recovered: [{ type: 'stall_recovered', durationMs: 1_200 }, { durationMs: 1_200 }],
  gap_jump: [
    { type: 'gap_jump', from: 10, to: 10.5, holeSec: 0.5, waitedMs: 300 },
    { from: 10, to: 10.5, holeSec: 0.5, waitedMs: 300 },
  ],
  gap_detected: [
    { type: 'gap_detected', mediaType: 'video', groupId: 7n },
    { mediaType: 'video', groupId: '7' },
  ],
  keyframe_waiting: [
    { type: 'keyframe_waiting', mediaType: 'video', groupId: 7n },
    { mediaType: 'video', groupId: '7' },
  ],
  skip_forward: [
    { type: 'skip_forward', mediaType: 'video', fromGroupId: 7n, toGroupId: 9n },
    { mediaType: 'video', fromGroupId: '7', toGroupId: '9' },
  ],
  partial_group_abandoned: [
    { type: 'partial_group_abandoned', mediaType: 'audio', fromGroupId: 7n, toGroupId: 8n, reason: 'late' },
    { mediaType: 'audio', fromGroupId: '7', toGroupId: '8', reason: 'late' },
  ],
  recovery_action: [{ type: 'recovery_action', action: { type: 'skip_forward' } }, { action: 'skip_forward' }],
  quality_switching: [
    { type: 'quality_switching', fromTrackName: 'video-720', toTrackName: 'video-360', reason: 'manual' },
    { fromTrackName: 'video-720', toTrackName: 'video-360', reason: 'manual' },
  ],
  quality_switched: [
    { type: 'quality_switched', fromTrackName: 'video-720', toTrackName: 'video-360', reason: 'manual' },
    { fromTrackName: 'video-720', toTrackName: 'video-360', reason: 'manual' },
  ],
  quality_switch_failed: [
    {
      type: 'quality_switch_failed',
      fromTrackName: 'video-720',
      toTrackName: 'video-360',
      reason: 'manual',
      error: new Error('boom'),
    },
    { fromTrackName: 'video-720', toTrackName: 'video-360', reason: 'manual', message: 'boom' },
  ],
  catch_up_changed: [
    { type: 'catch_up_changed', active: true, rate: 1.1, latencyMs: 3_000, targetMs: 2_000 },
    { active: true, rate: 1.1, latencyMs: 3_000, targetMs: 2_000 },
  ],
  error: [
    { type: 'error', error: { severity: 'fatal', source: 'connection', code: 4099, message: 'lost', timestampMs: 0 } },
    { severity: 'fatal', source: 'connection', code: 4099, message: 'lost' },
  ],
};

function summariseFacade<Type extends keyof FacadeEventMap>(type: Type): PlayaEventDetails {
  const [payload] = FACADE_CASES[type];

  return facadeEventDetails[type](payload);
}

function summariseEngine<Type extends keyof EngineEventMap>(type: Type): PlayaEventDetails {
  const [payload] = ENGINE_CASES[type];

  return engineEventDetails[type](payload);
}

function event(id: number): PlayaEvent {
  return { id, time: id * 10, source: 'engine', type: 'stall', details: { durationMs: 250 } };
}

describe('facadeEventDetails', () => {
  // SAFETY: `FACADE_CASES` has a key for each facade event, and only those.
  it.each(Object.keys(FACADE_CASES) as (keyof FacadeEventMap)[])('summarises %s', (type) => {
    expect(summariseFacade(type)).toEqual(FACADE_CASES[type][1]);
  });

  it('leaves out what an audio track does not name', () => {
    expect(facadeEventDetails.audiochange({ track: { index: 1, label: 'Spanish', codec: 'opus' } })).toEqual({
      label: 'Spanish',
    });
  });
});

describe('engineEventDetails', () => {
  // SAFETY: `ENGINE_CASES` has a key for each engine event, and only those.
  it.each(Object.keys(ENGINE_CASES) as (keyof EngineEventMap)[])('summarises %s', (type) => {
    expect(summariseEngine(type)).toEqual(ENGINE_CASES[type][1]);
  });

  it('keeps the optional fields Playa sends', () => {
    expect(engineEventDetails.session_closed({ type: 'session_closed', error: 0, reason: 'bye' })).toEqual({
      error: 0,
      reason: 'bye',
    });
    expect(engineEventDetails.session_goaway({ type: 'session_goaway', newSessionUri: URL })).toEqual({
      newSessionUri: URL,
    });
    expect(engineEventDetails.stall({ type: 'stall', durationMs: 900, cause: 'media-gap' })).toEqual({
      durationMs: 900,
      cause: 'media-gap',
    });
  });
});

describe('toRecoveryActionDetails', () => {
  it('names the action and keeps its fields, with bigints as strings', () => {
    expect(toRecoveryActionDetails({ type: 'resubscribe', startGroup: 12n })).toEqual({
      action: 'resubscribe',
      startGroup: '12',
    });
    expect(
      toRecoveryActionDetails({ type: 'track_restart', mediaType: 'video', trackName: 'video-720', attempt: 2 })
    ).toEqual({ action: 'track_restart', mediaType: 'video', trackName: 'video-720', attempt: 2 });
  });

  it('logs an action it does not know by its type only', () => {
    // SAFETY: a later Playa may add action types that 0.7.0 does not declare.
    const action = { type: 'playhead_recovery', behindMs: 400 } as unknown as Parameters<
      typeof toRecoveryActionDetails
    >[0];

    expect(toRecoveryActionDetails(action)).toEqual({ action: 'playhead_recovery' });
  });
});

describe('toErrorDetails', () => {
  it('keeps the primitive context and drops the cause and timestamp', () => {
    expect(toErrorDetails(ERROR)).toEqual({
      newTrackName: 'video-360',
      requestId: '9',
      severity: 'degraded',
      source: 'decoder',
      code: 4352,
      message: ERROR.message,
    });
  });
});

describe('appendEvent', () => {
  it('appends without changing the log it was given', () => {
    const events = [event(1)];

    expect(appendEvent(events, event(2))).toEqual([event(1), event(2)]);
    expect(events).toEqual([event(1)]);
  });

  it('keeps only the newest events', () => {
    let events: PlayaEvent[] = [];

    for (let id = 1; id <= PLAYA_EVENTS_LIMIT + 5; id++) events = appendEvent(events, event(id));

    expect(events).toHaveLength(PLAYA_EVENTS_LIMIT);
    expect(events[0]?.id).toBe(6);
  });
});
