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

- While paused, the live edge stays where it was at the pause. Playa stops its media timeline with playback, so
  `liveEdgeStart`, the end of `seekable` and the LIVE button do not move until playback resumes, and then catch up
  within a second or two. Paused at the edge, the LIVE button reads as live and cannot be pressed. A seek to live while
  paused lands on the edge as it was at the pause only once an earlier seek has landed; before that it settles where it
  is, with one `seeking` and one `seeked` and no error.
- With an MSF `accessibleWindowTime`, the start of `seekable` keeps sliding while paused and can reach the frozen end.
  The window then stays open but empty until playback resumes, and a seek in it settles where it is, with one
  `seeking` and one `seeked` and no error.
- A LOC stream that plays live (before any seek) resumes at the live edge after a pause, skipping what was published
  while paused. After a seek, LOC resumes where it paused, like CMAF.
- A video track (a Playa view) of another program (an MSF render group) is reached in two steps: Playa switches views
  only within the playing program, so the picture first shows that program's default view until the second step lands.
- Switching video tracks assumes every track of the broadcast runs on one media clock. Playa needs a map from the new
  track's time to the playing one, and the adapter maps them one to one, so tracks on different clocks would jump in
  time on a switch.

## License

[Apache-2.0](../../../LICENSE)
