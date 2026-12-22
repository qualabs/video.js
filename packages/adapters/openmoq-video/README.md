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
media subscription or a failed seek is a network error (2), a decoder failure is a decode error (3), and a catalog that
fails to load or parse, or a relay that refuses the stream, is source not supported (4). Any other fatal code is a
custom error (100) with Playa's message. A seek that fails without a fatal error ends with `seeked`, and playback stays
where it was or goes back to live. Playa's code and message stay in `error.data` as `playaErrorCode` and `message`. A
recoverable Playa error leaves `error` unset.

A browser Playa cannot play in (no WebTransport in a secure context, or no decoder) fails with code 4 before it
connects, with no `loadstart`, and Playa's support report in `error.data.support`. A relay that closes the session
also ends with a network error: Playa treats the closed session as terminal, so a new `source` is needed to play again.

As on a `<video>`, a fatal error leaves `paused` as it was, and `pause()` and `play()` still toggle it but play
nothing; a new `source` or `load()` connects again. A source that is not supported (4), or that fails before its
metadata loads, cannot play: `play()` rejects with `NotSupportedError`, as on a `<video>`. A failure before metadata
keeps the code above, though, so a relay that cannot be reached is still a network error (2), where a `<video>` would
report source not supported (4).

## Status

The engine is pre-release, so `@openmoq/playa` is pinned to an exact version. The adapter seeks only within the live
window of a stream that publishes an MSF media timeline (verified on CMAF and LOC), and has no captions.
Its exports are internal and may change without a major release.

## Known limitations

- Playa jumps to live only while playing, so before any seek a seek to live while paused settles where it is, with one
  `seeking` and one `seeked` and no error, and takes effect on play, which resumes at live. After a seek, including the
  one that resumes a pause (below), it lands on the current edge and stays paused.
- With an MSF `accessibleWindowTime`, the start of `seekable` slides on wall time, so it can reach the end if the media
  timeline stops arriving (for example, from a stalled publisher). The window then stays open but empty, and a seek in
  it is a seek to live: Playa jumps to live while playing before any seek, and otherwise the seek settles where it is,
  with one `seeking` and one `seeked` and no error.
- Without a media timeline, Playa resumes a pause at live, skipping what was published while paused. With one, playback
  resumes where it paused: until the first seek, `play()` seeks there, or to the newest entry if Playa can no longer
  fetch that point (for example, once the relay has dropped it). From the first seek, this one included, until the next
  load, Playa no longer follows live on its own: it does not catch up or jump to live when playback falls behind, and
  resumes each pause where it paused. A seek to live still reaches the edge by seeking to the newest entry.
- A video track (a Playa view) of another program (an MSF render group) is reached in two steps: Playa switches views
  only within the playing program, so the picture first shows that program's default view until the second step lands.
- Switching video tracks assumes every track of the broadcast runs on one media clock. Playa needs a map from the new
  track's time to the playing one, and the adapter maps them one to one, so tracks on different clocks would jump in
  time on a switch.

## License

[Apache-2.0](../../../LICENSE)
