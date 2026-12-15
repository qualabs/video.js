# Menu focus loss on audio track list changes

Reproduction of a known bug: when the audio track list changes while the Audio submenu of the settings menu is open, keyboard focus drops to `<body>`.

- Case 1, both players: the list drops below two tracks, so the Audio submenu hides and the settings menu closes.
- Case 2, React only: the focused track is removed while three or more remain. The HTML player moves focus to the checked option.

`fake-audio-tracks.ts` gives the media element a scriptable `audioTracks` list, since Chromium has no native one. `/menu-focus-loss-html.html` and `/menu-focus-loss-react.html` have buttons that arm each case with a 5 s delay, for trying it by hand.

`tests/menu-focus-loss.spec.ts` asserts that focus stays in the player, so it fails on purpose until the bug is fixed (expected: HTML case 1, React case 1, and React case 2 fail; HTML case 2 passes). From `apps/e2e`, with the packages built:

```bash
pnpm exec playwright test --config suites/player/playwright.config.ts tests/menu-focus-loss.spec.ts --project=vite-chromium --project=vite-firefox
```

`probe.cjs` is the script that confirmed the bug; with the player app served on port 5180, run `node suites/player/app/src/menu-focus-loss/probe.cjs <chromium|firefox> <html|react> <1|2>` from `apps/e2e` (it exits 1 when focus ends on `<body>`).
