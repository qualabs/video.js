# Playa DevTools sandbox (scratch branch)

`rafael/devtools-sandbox` is a scratch branch for testing, never a PR. It lets you try the Playa DevTools extension and the stats report (`createStatsSource(...).getStats()`) against `<openmoq-video>` with both CMAF and LOC.

Playa 0.7.0 already has the page bridge and `installPlayerDiagnostics` (`@openmoq/devtools` and `@openmoq/devtools/player` on npm), `@openmoq/player/diagnostics`, and the DevTools extension (`tools/devtools-extension` at the `v0.7.0` tag; it is never published). What only Playa `main` has is the stats report this page prints, `createStatsSource(...).getStats()`, and the extension's Stats tables and report-derived charts that read it. On this branch the workspace therefore takes `@openmoq/playa`, `@openmoq/player` and `@openmoq/devtools` from a local Playa clone through `link:` dependencies:

- `packages/adapters/openmoq-video/package.json`: `"@openmoq/playa": "link:../../../.playa/packages/playa"`
- `apps/sandbox/package.json`: `@openmoq/devtools` and `@openmoq/player`, linked the same way.

`.playa` is a gitignored symlink at the video.js root that you point at your Playa clone, so the clone can live anywhere. The linked packages resolve their own dependencies from the clone's `node_modules`, so the clone must be installed and built. The branch was verified against Playa `main` at `6676327` (2026-12-06).

The adapter itself is unchanged: the page reaches the Playa `Player` through the adapter's existing `engine` getter, forwarded by the element as `media.engine`.

## Steps

```bash
# 1. Playa main, anywhere (here next to video.js), installed and built. The build includes the extension.
git clone https://github.com/openmoq/moq-playa.git ../moq-playa
cd ../moq-playa && git checkout 6676327   # or a newer main
pnpm install --frozen-lockfile && pnpm -r build
cd -

# 2. In video.js, on this branch: point .playa at the clone, then install and build.
git checkout rafael/devtools-sandbox
ln -sfn "$(cd ../moq-playa && pwd)" .playa
pnpm install
pnpm build:packages            # if it fails with `spawn EBUSY`: pnpm exec vp run --no-cache build:packages

# 3. Run the sandbox.
pnpm dev:sandbox
```

Rebuild Playa (`pnpm -r build` in the clone) after pulling it; the sandbox reads its `dist/`.

4. Open the page in its own tab, not inside the sandbox shell: the diagnostic bridge refuses to install in an iframe.
   `http://localhost:5173/openmoq-devtools/?url=<relay>&ns=<namespace>&v=<draft>&packaging=cmaf|loc`
5. In Chrome, go to `chrome://extensions`, turn on Developer mode, click **Load unpacked** and choose `<moq-playa>/tools/devtools-extension/dist`.
6. Open DevTools on the sandbox tab, docked to its window (⋮ → *Dock side*: bottom, left or right; the panel does not attach reliably with DevTools undocked into a separate window), go to the **Playa** panel and click **Attach to page** (the `Attach | Probe` toggle beside it only switches the panel's mode). Chrome asks once to grant the origin (`http://localhost:5173`); after that the panel attaches by itself while it is open on that origin.

Below the player, the page prints whether the bridge and the diagnostics are installed, then the full `getStats()` report, refreshed every second. `globalThis.devtoolsSandbox` exposes the media element, the registry and the last report in the console.

## Query params

| Param | Meaning | Default |
| --- | --- | --- |
| `url` | Relay URL | `https://127.0.0.1:4433/moq` |
| `ns` | Namespace. The page connects only when it is present. | none |
| `v` | MOQT draft: 14, 16, 18 or 22 | 18 |
| `hash` | SHA-256 (hex) of a self-signed relay certificate | none |
| `packaging` | `cmaf` or `loc`: what the broadcast carries | `cmaf` |
| `autoplay` | `1` plays muted as soon as the source loads | off |
| `exposure` | `production` sets that diagnostic exposure label | `development` |

Playa picks CMAF or LOC from the catalog; `packaging` does not change that. It only decides whether the `<video>` is handed to `installPlayerDiagnostics` (CMAF plays through MSE on the `<video>`; LOC draws on a canvas, and Playa asks not to pass a hidden video then). The diagnostics are installed on each new engine at `loadstart`, before it connects, so the panel sees the handshake. If the catalog plays the other packaging, the status line says so: reload with the right value.

## CMAF and LOC differ

With CMAF, Playa does not count `framesDecoded` or `framesRendered`: MSE decodes and presents inside the browser, so the `video-playout` entry omits them, and the DevTools frame charts show them as unavailable. Judge CMAF progress by the `moq-session` objects and bytes, `playback.videoBufferDepth` and the element's `currentTime`. With LOC, both counters are present and grow.
