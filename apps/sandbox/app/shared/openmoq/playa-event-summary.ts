import type { PlayerError, PlayerEventMap, PlayerRecoveryAction } from '@openmoq/player';
import { isBoolean, isNumber, isString, isUndefined } from '@videojs/utils/predicate';

import type { PlayaPlayer } from './playa-summary';

export const PLAYA_EVENTS_LIMIT = 200;

export type PlayaEventDetails = Record<string, string | number | boolean>;

export interface PlayaEvent {
  id: number;
  time: number;
  source: 'facade' | 'engine';
  type: string;
  details: PlayaEventDetails;
}

// The adapter owns `@openmoq/playa`, so the facade payloads are declared here; `player.on` checks them against Playa's.
export interface FacadeEventMap {
  statechange: { state: PlayaPlayer['state'] };
  audiochange: { track: PlayaPlayer['audioTracks'][number] };
  audiochangefailed: { trackId: string; message: string };
  qualitychange: { level: PlayaPlayer['levels'][number]; auto: boolean };
  programchange: { program: PlayaPlayer['programs'][number] | null };
  programchangefailed: { programId: string; message: string };
  viewchange: { view: PlayaPlayer['views'][number] | null };
  viewchangefailed: { viewId: string; message: string };
}

export type EngineEventMap = Pick<
  PlayerEventMap,
  | 'session_connecting'
  | 'session_established'
  | 'session_goaway'
  | 'session_migrated'
  | 'session_closed'
  | 'request_goaway'
  | 'catalog_received'
  | 'catalog_updated'
  | 'track_subscribed'
  | 'track_unsubscribed'
  | 'track_subscribe_failed'
  | 'track_ended'
  | 'first_frame'
  | 'stall'
  | 'stall_recovered'
  | 'gap_jump'
  | 'gap_detected'
  | 'keyframe_waiting'
  | 'skip_forward'
  | 'partial_group_abandoned'
  | 'recovery_action'
  | 'quality_switching'
  | 'quality_switched'
  | 'quality_switch_failed'
  | 'catch_up_changed'
  | 'error'
>;

type EventDetailsMap<EventMap> = { [Type in keyof EventMap]: (event: EventMap[Type]) => PlayaEventDetails };

const RECOVERY_ACTION_FIELDS = new Set([
  'reason',
  'startGroup',
  'trigger',
  'byMs',
  'trackName',
  'mediaType',
  'attempt',
]);

function toDetailValue(value: unknown): string | number | boolean | undefined {
  if (typeof value === 'bigint') return String(value);

  if (isString(value) || isNumber(value) || isBoolean(value)) return value;

  return undefined;
}

function toPrimitiveDetails(entries: [string, unknown][]): PlayaEventDetails {
  const details: PlayaEventDetails = {};

  for (const [key, value] of entries) {
    const detail = toDetailValue(value);

    if (!isUndefined(detail)) details[key] = detail;
  }

  return details;
}

export function toRecoveryActionDetails({ type, ...fields }: PlayerRecoveryAction): PlayaEventDetails {
  const known = Object.entries(fields).filter(([key]) => RECOVERY_ACTION_FIELDS.has(key));

  return { action: type, ...toPrimitiveDetails(known) };
}

export function toErrorDetails({ severity, source, code, message, context }: PlayerError): PlayaEventDetails {
  return { ...toPrimitiveDetails(Object.entries(context ?? {})), severity, source, code, message };
}

export const facadeEventDetails: EventDetailsMap<FacadeEventMap> = {
  statechange: ({ state }) => ({ state }),
  audiochange: ({ track: { trackName, label, language } }) => ({
    ...(!isUndefined(trackName) && { trackName }),
    label,
    ...(!isUndefined(language) && { language }),
  }),
  audiochangefailed: ({ trackId, message }) => ({ trackId, message }),
  qualitychange: ({ level: { trackName, label, bitrate }, auto }) => ({ trackName, label, bitrate, auto }),
  programchange: ({ program }) => (program ? { programId: program.id, label: program.label } : {}),
  programchangefailed: ({ programId, message }) => ({ programId, message }),
  viewchange: ({ view }) => (view ? { viewId: view.id, label: view.label } : {}),
  viewchangefailed: ({ viewId, message }) => ({ viewId, message }),
};

export const engineEventDetails: EventDetailsMap<EngineEventMap> = {
  session_connecting: ({ url }) => ({ url }),
  // Playa 0.7.0 announces `selectedVersion` as 0n; `playaSession.draft` has the negotiated one.
  session_established: () => ({}),
  session_goaway: ({ newSessionUri }) => ({ ...(!isUndefined(newSessionUri) && { newSessionUri }) }),
  session_migrated: () => ({}),
  session_closed: ({ error, reason }) => ({
    ...(!isUndefined(error) && { error }),
    ...(!isUndefined(reason) && { reason }),
  }),
  request_goaway: ({ requestId, newSessionUri, trackName }) => ({
    requestId: String(requestId),
    newSessionUri,
    ...(!isUndefined(trackName) && { trackName }),
  }),
  catalog_received: ({ catalog }) => ({ trackCount: catalog.tracks.length }),
  catalog_updated: ({ catalog }) => ({ trackCount: catalog.tracks.length }),
  track_subscribed: ({ trackName, mediaType, requestId }) => ({ trackName, mediaType, requestId: String(requestId) }),
  track_unsubscribed: ({ trackName, reason }) => ({ trackName, reason }),
  track_subscribe_failed: ({ trackName, mediaType, requestId, errorCode, reason }) => ({
    trackName,
    mediaType,
    requestId: String(requestId),
    errorCode: String(errorCode),
    reason,
  }),
  track_ended: ({ mediaType }) => ({ mediaType }),
  first_frame: () => ({}),
  stall: ({ durationMs, cause }) => ({ durationMs, ...(!isUndefined(cause) && { cause }) }),
  stall_recovered: ({ durationMs }) => ({ durationMs }),
  gap_jump: ({ from, to, holeSec, waitedMs }) => ({ from, to, holeSec, waitedMs }),
  gap_detected: ({ mediaType, groupId }) => ({ mediaType, groupId: String(groupId) }),
  keyframe_waiting: ({ mediaType, groupId }) => ({ mediaType, groupId: String(groupId) }),
  skip_forward: ({ mediaType, fromGroupId, toGroupId }) => ({
    mediaType,
    fromGroupId: String(fromGroupId),
    toGroupId: String(toGroupId),
  }),
  partial_group_abandoned: ({ mediaType, fromGroupId, toGroupId, reason }) => ({
    mediaType,
    fromGroupId: String(fromGroupId),
    toGroupId: String(toGroupId),
    reason,
  }),
  recovery_action: ({ action }) => toRecoveryActionDetails(action),
  quality_switching: ({ fromTrackName, toTrackName, reason }) => ({ fromTrackName, toTrackName, reason }),
  quality_switched: ({ fromTrackName, toTrackName, reason }) => ({ fromTrackName, toTrackName, reason }),
  quality_switch_failed: ({ fromTrackName, toTrackName, reason, error }) => ({
    fromTrackName,
    toTrackName,
    reason,
    message: error.message,
  }),
  catch_up_changed: ({ active, rate, latencyMs, targetMs }) => ({ active, rate, latencyMs, targetMs }),
  error: ({ error }) => toErrorDetails(error),
};

export function appendEvent(events: readonly PlayaEvent[], event: PlayaEvent): PlayaEvent[] {
  return [...events.slice(1 - PLAYA_EVENTS_LIMIT), event];
}
