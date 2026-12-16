# Vendored OpenMOQ Playa (live-seek demo build)

Tarballs of the `@openmoq/*` packages that `@openmoq/playa` needs at runtime, packed from
[qualabs/moq-playa](https://github.com/qualabs/moq-playa) branch `rafael/live-seek` at
`5eb4824eef02e73d8919d2f458d2f0ff25137468` (2026-12-16): `openmoq/main` `d220405` plus fifteen commits. Their
`package.json` still says `0.7.0`; the file names carry the commit.

- `2ef1bfe` Write depends and mimeType in MSF catalogs
- `daf8ea0` Route a media timeline and size the history cache from the environment in node-relay
- `9d4e1f3` Publish a media timeline and one group per chunk from node-publisher
- `2f9f325` Expose the start of the seekable window
- `d15ea22` Document that seekableStart can name a start seek() refuses and can change without an event
- `8e25c23` Narrow seekableStart on the seek-context error and pair its undefined cases with a transition
- `67bec74` Name the timeline alias of the video-only fixture in the publisher rounding test
- `bb8e176` Show a video-only 1 s fixture and per-track relay sizing for the node-publisher timeline
- `68e659f` Export the first-sample PTS reader from @openmoq/browser and use it in node-publisher
- `b140e9d` Start the seekable window at the earliest entry inside accessibleWindowTime
- `9638954` Note that a timeline publisher restart needs a relay restart or a later start loop
- `f32ca36` Refuse a node-publisher timeline over video tracks chunked differently
- `25c861b` Send node-publisher per-chunk groups through sendGroup
- `c90c0fa` Read the node-publisher timeline PTS with parseCmafChunk and drop the @openmoq/browser export
- `5eb4824` Keep the media timeline forwarded while paused

The packages:

- `@openmoq/playa`, `player`, `browser`, `msf`, `webtransport`, `transport`, `loc`, `locmaf`, `playback`

`packages/adapters/openmoq-video` depends on the `playa` tarball, and the `overrides` in `pnpm-workspace.yaml` send every
`@openmoq/*` to these files, so each package resolves once.

This branch (`rafael/openmoq-video-live-seek`) exists for the live-seek demo and never merges into `main` as is. The
directory goes away once Playa publishes a release with these changes; the adapter then pins that version again.

## Regenerate

```sh
git clone https://github.com/qualabs/moq-playa && cd moq-playa
git checkout <sha>
pnpm install --frozen-lockfile && pnpm build
for p in playa player browser msf webtransport transport loc locmaf playback; do
  (cd packages/$p && pnpm pack --pack-destination <out>)
done
# rename each to openmoq-<name>-<version>-<short-sha>.tgz, copy here,
# update the file: paths in packages/adapters/openmoq-video/package.json and pnpm-workspace.yaml, then pnpm install
```
