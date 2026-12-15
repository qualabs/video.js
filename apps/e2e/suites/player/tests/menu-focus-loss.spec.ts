import { expect, type Page, test } from '@playwright/test';

import { PlayerPage } from '../../../shared/page-objects/player';

/**
 * Keyboard focus while the audio track list changes under an open Audio submenu of the settings menu. Each case asserts
 * that focus stays in the player; see `app/src/menu-focus-loss/README.md`.
 */

const CASES = [
  { name: 'the list drops below two tracks', labels: ['Track A', 'Track B'], focused: 'Track A', removeIndex: 1 },
  {
    name: 'the focused track is removed',
    labels: ['Track A', 'Track B', 'Track C'],
    focused: 'Track C',
    removeIndex: 2,
  },
];

/** Describe the deepest focused element, through shadow roots. */
function getFocus(page: Page): Promise<{ body: boolean; inPlayer: boolean; text: string }> {
  return page.evaluate(() => {
    let element = document.activeElement;

    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;

    return {
      body: !element || element === document.body,
      inPlayer: !!element?.closest('video-player, .media-skin'),
      text: element?.textContent?.trim() ?? '',
    };
  });
}

/** Press `key` until the focused element's text starts with `text`; a menu item's text includes its current value. */
async function pressUntilFocused(page: Page, key: string, text: string): Promise<void> {
  await expect
    .poll(async () => {
      if ((await getFocus(page)).text.startsWith(text)) return true;

      await page.keyboard.press(key);
      return (await getFocus(page)).text.startsWith(text);
    })
    .toBe(true);
}

for (const framework of ['html', 'react']) {
  test.describe(`Settings menu focus on audio track list changes — ${framework}`, () => {
    for (const { name, labels, focused, removeIndex } of CASES) {
      test(`keeps focus in the player when ${name}`, async ({ page }) => {
        const player = new PlayerPage(page);

        await page.goto(`/menu-focus-loss-${framework}.html`);
        await player.waitForMediaReady();
        await page.evaluate((labels) => window.setAudioTracks(labels), labels);

        await player.settingsButton.focus();
        await page.keyboard.press('Enter');
        await pressUntilFocused(page, 'ArrowDown', 'Audio');
        await page.keyboard.press('Enter');
        await pressUntilFocused(page, 'ArrowDown', focused);

        await page.evaluate((index) => window.removeAudioTrackAt(index), removeIndex);
        // Let the list change settle: the menu reacts over a few frames.
        await page.waitForTimeout(500);

        const focus = await getFocus(page);

        expect(focus.body, 'focus must not drop to <body>').toBe(false);
        expect(focus.inPlayer, `focus must stay in the player, not on "${focus.text}"`).toBe(true);
      });
    }
  });
}
