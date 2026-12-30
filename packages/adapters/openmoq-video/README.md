# @videojs/openmoq-video

[OpenMOQ Playa](https://github.com/openmoq/moq-playa) playback adapter for Video.js. It plays a Media over QUIC (MOQT)
broadcast from a relay: CMAF tracks through a `<video>` and LOC tracks onto a `<canvas>` beside it. It exposes the
adapter, its props, and defaults; the HTML and React façades live in `@videojs/html` and `@videojs/react`.

```bash
pnpm add @videojs/html @videojs/openmoq-video
# or
pnpm add @videojs/react @videojs/openmoq-video
```

## Usage

```ts
import '@videojs/html/media/openmoq-video';

document.querySelector('openmoq-video')!.source = {
  url: 'https://relay.example.com/moq',
  namespace: 'live/stream',
};
```

```tsx
import { OpenMoqVideo } from '@videojs/react/media/openmoq-video';

<OpenMoqVideo source={{ url: 'https://relay.example.com/moq', namespace: 'live/stream' }} />;
```

A relay with a self-signed certificate also needs its SHA-256 hash as `certHash`.

Set `source`, not `src`: a stream is identified by its relay URL and its namespace. `src` (and the `src` attribute)
only replaces the relay URL of the current `source`, so on its own it loads nothing; development builds warn about it.

## Requirements

- The browser must support WebTransport, in a secure context (HTTPS or `localhost`).
- A Content Security Policy must allow the relay origin in `connect-src`.

## Errors

A fatal Playa error becomes the media's `error`, a `MediaError` with the code that fits it: a lost connection, a failed
media subscription or a failed seek is a network error (2), a decoder failure, or a failure to set up or restore CMAF
or LOCMAF media after the first frame, is a decode error (3), and a catalog that fails to load or parse, a CMAF or
LOCMAF track whose catalog setup cannot configure playback before the first frame, or a relay that refuses the stream,
is source not supported (4). Any other fatal code is a custom error (100) with Playa's message. A seek that fails
without a fatal error ends with `seeked`, and playback stays where it was or goes back to live. Playa's code and
message stay in `error.data` as `playaErrorCode` and `message`. A recoverable Playa error leaves `error` unset.

A browser Playa cannot play in (no WebTransport in a secure context, or no decoder) fails with code 4 before it
connects, with no `loadstart`, and Playa's support report in `error.data.support`. A relay that closes the session
also ends with a network error: Playa treats the closed session as terminal and never opens a new one, so without
`reconnect` (below) a new `source` is needed to play again.

As on a `<video>`, a fatal error leaves `paused` as it was, and `pause()` and `play()` still toggle it but play
nothing; a new `source` or `load()` connects again. A source that is not supported (4), or that fails before its
metadata loads, cannot play: `play()` rejects with `NotSupportedError`, as on a `<video>`. A failure before metadata
keeps the code above, though, so a relay that cannot be reached is still a network error (2), where a `<video>` would
report source not supported (4).

## Reconnection

Set `reconnect` (the `reconnect` attribute on `<openmoq-video>`) to build new Players after a fatal error instead of
failing. It applies only to a live stream that has loaded its metadata, and only to errors a new session can fix: a
lost connection, a starved stream, a wedged media element or an unrecoverable gap, a decoder failure, and a failed seek.
A first load that fails, an on-demand stream, a codec or catalog the browser cannot play, invalid init data, and a
failure to restore media state during playback (a decode error) still fail at once.

- The media fires `emptied`, then `loadstart` for each attempt, and shows waiting rather than an error. `paused`
  keeps its value: a stream that was playing resumes at live on the new Player's first frame (audio-only LOC, which has
  no frames, once its catalog loads), and one that was paused comes back paused once its catalog loads. `play()` and
  `pause()` during the outage take effect on that Player. On LOC, a `pause()` ends the outage once the Player has its
  catalog, with the next `play()` at live. On CMAF, Playa fails a Player paused after `play()` and before its first
  frame, so the outage continues and a later attempt, which is not played, comes back paused.
- Up to 6 attempts follow waits of 1, 2, 4, 8, 8 and 8 s, each with ±20% jitter, and an attempt that has not played
  within 15 s fails. A relay that refuses the stream during an attempt is retried, as its publisher may not be back yet,
  and so is a refusal or a CMAF first-frame timeout within 30 s of a reconnect, since a stream that comes back paused,
  or audio-only, ends its outage before any media arrives. That outage then goes on: the media fires `emptied` again,
  its attempts carry over, and it counts once toward the limit of outages below.
  An object tunes the budget: `{ attempts, delaysMs, attemptTimeoutMs }`. The attempts used count again from zero for
  an outage that starts 30 s or more after the last reconnect, or after a new `source` or `load()`.
- Once the attempts run out, `error` reports a network error (2) if the last attempt could not connect, was refused or
  timed out, and otherwise the code of the error that started the outage. `error.data` adds `reconnectAttempts` and
  `lastFailure` to that error's `playaErrorCode` and `message`. More than 5 outages within 10 minutes report the error
  at once, with `capped: true`. Either way the error counts as after metadata, so `play()` does not reject with
  `NotSupportedError` unless the code is 4. Turning `reconnect` off during an outage reports the error at once.
- The new Player starts at the live edge. A rendition, audio track or view picked before the outage goes back to
  automatic or the default.

## Status

The engine is pre-release, so `@openmoq/playa` is pinned to an exact version. The adapter seeks only within the live
window of a stream that publishes an MSF media timeline, a window it keeps if the stream turns on-demand (verified on
CMAF and LOC), and has no captions.
Its exports are internal and may change without a major release.

## Known limitations

- Playa jumps to live only while playing, so before any seek a seek to live while paused settles where it is, with one
  `seeking` and one `seeked` and no error, and takes effect on play, which resumes at live. After a seek, including the
  one that resumes a pause (below), it lands on the current edge and stays paused.
- With an MSF `accessibleWindowTime`, the start of `seekable` slides on wall time, so it can reach the end if the media
  timeline stops arriving (for example, from a stalled publisher). The window then stays open but empty, and a seek in
  it is a seek to live: Playa jumps to live while playing before any seek, and otherwise the seek settles where it is,
  with one `seeking` and one `seeked` and no error.
- Without a seek window, which needs a media timeline that covers every selected track, Playa resumes a pause at live,
  skipping what was published while paused. With one, playback resumes where it paused: until the first seek, `play()`
  seeks there, or to the newest entry if Playa can no longer fetch that point (for example, once the relay has dropped
  it). From the first seek, this one included, until the next load, Playa no longer follows live on its own: it does not
  catch up or jump to live when playback falls behind, and resumes each pause where it paused. A seek to live still
  reaches the edge by seeking to the newest entry.
- On CMAF, Playa fails a Player paused after `play()` and before its first frame once its 10 s first-frame deadline
  passes, so a first load paused that early reports a media error (3)
  ([openmoq/moq-playa#141](https://github.com/openmoq/moq-playa/issues/141)).
- A recorded audio-only stream is `on-demand` with a `NaN` duration: the duration comes from the catalog's video track.
- When Playa's media timeline stops updating or goes away (for example, after a catalog update), the live edge stays at
  its last entry, since Playa keeps reporting that entry as its `duration`. The LIVE indicator can then stay lit behind
  live, and the LIVE button does nothing. After a seek on CMAF, nothing reaches live again until the next load.
- When the media timeline covers the audio but not the selected video, the live edge (Playa's `duration`) and
  `currentTime` count different clocks, so the LIVE indicator stays off.

## License

[Apache-2.0](../../../LICENSE)
