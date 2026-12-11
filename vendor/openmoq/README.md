# Vendored OpenMOQ Playa (unreleased `main`)

Tarballs of the `@openmoq/*` packages that `@openmoq/playa` needs at runtime, packed from
[openmoq/moq-playa](https://github.com/openmoq/moq-playa) `main` at
`9979b50312cee827877e75a1e012bb14b5f8fd3f` (2026-12-11). Their `package.json` still says `0.7.0`; the file names carry
the commit.

- `@openmoq/playa`, `player`, `browser`, `msf`, `webtransport`, `transport`, `loc`, `locmaf`, `playback`

`packages/adapters/openmoq-video` depends on the `playa` tarball, and the `overrides` in `pnpm-workspace.yaml` send every
`@openmoq/*` to these files, so each package resolves once.

This branch (`rafael/openmoq-video-playa-next`) is an integration branch and never merges into `main` as is. The
directory goes away once Playa publishes a release with these changes; the adapter then pins that version again.

## Regenerate

```sh
git clone https://github.com/openmoq/moq-playa && cd moq-playa
git checkout <sha>
pnpm install --frozen-lockfile && pnpm build
for p in playa player browser msf webtransport transport loc locmaf playback; do
  (cd packages/$p && pnpm pack --pack-destination <out>)
done
# rename each to openmoq-<name>-<version>-<short-sha>.tgz, copy here,
# update the file: paths in packages/adapters/openmoq-video/package.json and pnpm-workspace.yaml, then pnpm install
```
