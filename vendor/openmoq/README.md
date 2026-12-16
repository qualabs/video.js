# Vendored OpenMOQ Playa (live-seek demo build)

Tarballs of the `@openmoq/*` packages that `@openmoq/playa` needs at runtime, packed from
[qualabs/moq-playa](https://github.com/qualabs/moq-playa) branch `rafael/live-seek` at
`2f9f3255ab9ac7b23c1517a6c2871dbf42ada8c7` (2026-12-16): `openmoq/main` `d220405` plus four commits that add
`seekableStart` and an MSF media timeline in the example publisher. Their `package.json` still says `0.7.0`; the file
names carry the commit.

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
# update the file: paths in packages/adapters/openmoq-video/package.json and pnpm-workspace.yaml,
# then pnpm install --update-checksums
```
