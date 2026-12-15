// Logs focus, menu state, and events around the audio track list change; exits 1 if focus ends on <body>.
// Usage, with the player app served: BASE=http://localhost:5180 node probe.cjs <chromium|firefox|webkit> <html|react> <1|2>
const pw = require('playwright-core');
const [browserName = 'chromium', framework = 'html', scenario = '1'] = process.argv.slice(2);
const BASE = process.env.BASE || 'http://localhost:5180';

const describeActive = () => {
  let el = document.activeElement;

  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;

  if (!el) return 'null';

  const attr = (n) => el.getAttribute && el.getAttribute(n);
  const parts = [
    el.tagName.toLowerCase(),
    attr('role') && `role=${attr('role')}`,
    attr('data-part') && `part=${attr('data-part')}`,
    attr('class') && `class=${attr('class').split(' ').slice(0, 2).join('.')}`,
    `text="${(el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40)}"`,
    `connected=${el.isConnected}`,
    `hidden=${!!el.closest('[hidden]')}`,
    `inert=${!!el.closest('[inert]')}`,
    `body=${el === document.body}`,
  ];

  return parts.filter(Boolean).join(' ');
};

const menuState = () => {
  const all = [];
  const walk = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.getAttribute('role') === 'menu') all.push(el);

      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };

  walk(document);
  const open = all.map((m) => ({
    submenu: m.hasAttribute('data-submenu'),
    open: m.hasAttribute('data-open'),
    ending: m.hasAttribute('data-ending-style'),
    popoverOpen: (() => {
      try {
        return m.matches(':popover-open');
      } catch {
        return null;
      }
    })(),
    hidden: m.hidden || !!m.closest('[hidden]'),
    items: [...m.querySelectorAll('[role^="menuitem"]')]
      .filter((i) => !i.closest('[hidden]'))
      .map((i) => i.textContent.trim().replace(/\s+/g, ' ').slice(0, 25)),
  }));

  return JSON.stringify(open);
};

(async () => {
  const browser = await pw[browserName].launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  const errors = [];

  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`);
  });
  const log = (...a) => console.log(`[${browserName}/${framework}/case${scenario}]`, ...a);
  const active = async (label) => log(`${label}: ${await page.evaluate(describeActive)}`);

  await page.goto(`${BASE}/menu-focus-loss-${framework}.html`);
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 1, null, { timeout: 30000 });

  const labels = scenario === '1' ? ['Track A', 'Track B'] : ['Track A', 'Track B', 'Track C'];

  await page.evaluate((l) => window.setAudioTracks(l), labels);
  await page.waitForTimeout(300);

  // Open settings with the keyboard.
  const settings = page.locator('.media-settings-menu-trigger, button[aria-label="Settings"]').first();

  await settings.focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  await active('after Enter on Settings');

  // Arrow down to the Audio item, then open its submenu with Enter.
  for (let i = 0; i < 8; i++) {
    const text = await page.evaluate(describeActive);
    if (/text="Audio/.test(text)) break;

    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(80);
  }

  await active('on Audio item');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(600);
  await active('after Enter on Audio');

  // Case 2: move to the last option (Track C).
  if (scenario === '2') {
    for (let i = 0; i < 6; i++) {
      if (/text="Track C/.test(await page.evaluate(describeActive))) break;

      await page.keyboard.press('ArrowDown');
      await page.waitForTimeout(80);
    }
  }

  await active('BEFORE mutation');
  await page.evaluate(() => {
    window.__events = [];
    const t0 = performance.now();
    const desc = (el) =>
      el
        ? `${el.tagName.toLowerCase()}${el.getAttribute?.('role') ? '[' + el.getAttribute('role') + ']' : ''}"${(el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 20)}"`
        : 'null';
    const push = (s) => window.__events.push(`${(performance.now() - t0).toFixed(1)}ms ${s}`);

    document.addEventListener(
      'focusout',
      (e) =>
        push(
          `focusout ${desc(e.composedPath()[0])} -> relatedTarget ${desc(e.relatedTarget)}; target visible=${e.composedPath()[0].checkVisibility?.()} display-of-submenu=${e.composedPath()[0].closest?.('[role=menu]') ? getComputedStyle(e.composedPath()[0].closest('[role=menu]')).display : 'n/a'} connected=${e.composedPath()[0].isConnected} hidden-ancestor=${e.composedPath()[0].closest('[hidden]')?.tagName.toLowerCase() ?? 'none'} inert-ancestor=${e.composedPath()[0].closest('[inert]')?.tagName.toLowerCase() ?? 'none'} own-display=${getComputedStyle(e.composedPath()[0]).display}\n      stack: ${new Error().stack
            .split('\n')
            .slice(2, 9)
            .map((l) =>
              l
                .trim()
                .replace(/\(?https?:\/\/[^/]+/, '(')
                .replace(/\?v=[0-9a-f]+/, '')
            )
            .join('\n             ')}`
        ),
      true
    );
    document.addEventListener(
      'open-change',
      (e) => {
        const t = e.composedPath()[0];

        push(
          `open-change open=${e.detail.open} reason=${e.detail.reason} on ${t.tagName.toLowerCase()}${t.hasAttribute('data-submenu') ? '[submenu]' : '[root]'}`
        );
      },
      true
    );
    document.addEventListener('focusin', (e) => push(`focusin ${desc(e.composedPath()[0])}`), true);
    window.__items = [];
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (/^menuitem/.test(el.getAttribute('role') || '')) window.__items.push(el);

        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };

    walk(document);
    new MutationObserver((records) => {
      for (const r of records) {
        for (const n of r.removedNodes) if (n.nodeType === 1) push(`removed ${desc(n)}`);

        for (const n of r.addedNodes) if (n.nodeType === 1) push(`added ${desc(n)}`);

        if (r.type === 'attributes' && ['hidden', 'data-open', 'inert'].includes(r.attributeName))
          push(`attr ${r.attributeName}=${r.target.getAttribute(r.attributeName)} on ${desc(r.target)}`);
      }
    }).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['hidden', 'data-open', 'inert'],
    });
  });
  await page.evaluate(() => {
    let el = document.activeElement;

    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;

    window.__before = el;
  });
  const beforeState = () => {
    const el = window.__before;

    return `previously focused element: connected=${el.isConnected} hidden-ancestor=${!!el.closest('[hidden]')} visible=${el.checkVisibility ? el.checkVisibility() : 'n/a'}`;
  };

  log('menus before:', await page.evaluate(menuState));

  await page.evaluate((i) => window.removeAudioTrackAt(i), scenario === '1' ? 1 : 2);
  log('tracks now:', await page.evaluate(() => document.querySelector('video').audioTracks.length));
  await page.waitForTimeout(50);
  await active('AFTER mutation +50ms');
  await page.waitForTimeout(1000);
  await active('AFTER mutation +1s');
  const lost = await page.evaluate(() => {
    let el = document.activeElement;

    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;

    return !el || el === document.body;
  });

  log(await page.evaluate(beforeState));
  log('events:\n  ' + (await page.evaluate(() => window.__events)).join('\n  '));
  log(
    'menu items present before, still connected after:',
    await page.evaluate(() =>
      window.__items
        .map((i) => `${(i.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 20)}:${i.isConnected}`)
        .join(', ')
    )
  );
  log('menus after:', await page.evaluate(menuState));

  for (const key of ['ArrowDown', 'ArrowUp', 'Escape', 'Tab']) {
    await page.keyboard.press(key);
    await page.waitForTimeout(400);
    await active(`after ${key}`);
  }

  log('menus end:', await page.evaluate(menuState));

  if (errors.length) log('console:', errors.slice(0, 8));

  await browser.close();
  log(lost ? 'FAIL: focus dropped to <body>' : 'PASS: focus stayed off <body>');
  process.exitCode = lost ? 1 : 0;
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
