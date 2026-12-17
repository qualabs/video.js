import type { AnyPlayerStore } from '@videojs/core/dom';
import { registerI18n, resetI18nRegistry } from '@videojs/core/i18n';
import { ContextProvider } from '@videojs/element/context';
import type { MediaVideoTrackState } from '@videojs/media';
import { createStore } from '@videojs/store';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { MediaI18nProviderElement } from '../../../i18n/provider-element';
import { playerContext } from '../../../player/context';
import { MenuElement } from '../../menu/element';
import { MenuItemIndicatorElement } from '../../menu/item-indicator';
import { MenuRadioGroupElement } from '../../menu/radio-group';
import { MenuRadioItemElement } from '../../menu/radio-item';
import { UIElement } from '../../ui-element';
import { VideoTrackRadioGroupElement } from '../element';

let tagCounter = 0;

function uniqueTag(base: string): string {
  return `${base}-${tagCounter++}`;
}

function createElement<Element extends HTMLElement>(Base: abstract new () => Element): Element {
  const tag = uniqueTag('test-el');

  customElements.define(tag, class extends (Base as unknown as typeof HTMLElement) {});
  return document.createElement(tag) as Element;
}

function defineElement(tagName: string, Base: CustomElementConstructor): void {
  if (!customElements.get(tagName)) {
    customElements.define(tagName, Base);
  }
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function waitForAssertion(assertion: () => void): Promise<void> {
  let error: unknown;

  for (let index = 0; index < 10; index++) {
    try {
      assertion();
      return;
    } catch (caught) {
      error = caught;
      await nextFrame();
    }
  }

  throw error;
}

function createVideoTrackStore({
  videoTrackList = [
    { id: '0', number: 1, kind: 'main', label: 'Front', language: '', selected: true },
    { id: '1', number: 2, kind: 'alternative', label: 'Side', language: '', selected: false },
  ],
  selectVideoTrack = vi.fn(),
}: {
  videoTrackList?: MediaVideoTrackState['videoTrackList'] | undefined;
  selectVideoTrack?: MediaVideoTrackState['selectVideoTrack'] | undefined;
} = {}): AnyPlayerStore {
  return createStore<unknown>()<MediaVideoTrackState>({
    name: 'videoTrack',
    state: () => ({
      videoTrackList,
      selectVideoTrack,
    }),
  }) as unknown as AnyPlayerStore;
}

class TestPlayerProviderElement extends UIElement {
  store: AnyPlayerStore = createVideoTrackStore();

  readonly #provider = new ContextProvider(this, { context: playerContext });

  override connectedCallback(): void {
    this.#provider.setValue(this.store);
    super.connectedCallback();
  }

  setStore(store: AnyPlayerStore): void {
    this.store = store;
    this.#provider.setValue(store);
  }
}

defineElement(MenuElement.tagName, MenuElement);
defineElement(MenuRadioGroupElement.tagName, MenuRadioGroupElement);
defineElement(MenuRadioItemElement.tagName, MenuRadioItemElement);
defineElement(MenuItemIndicatorElement.tagName, MenuItemIndicatorElement);
defineElement(VideoTrackRadioGroupElement.tagName, VideoTrackRadioGroupElement);
defineElement(MediaI18nProviderElement.tagName, MediaI18nProviderElement);
defineElement('test-video-track-player', TestPlayerProviderElement);

function setup({
  videoTrackList,
  selectVideoTrack,
  locale,
}: {
  videoTrackList?: MediaVideoTrackState['videoTrackList'] | undefined;
  selectVideoTrack?: MediaVideoTrackState['selectVideoTrack'] | undefined;
  locale?: string | undefined;
} = {}) {
  const store = createVideoTrackStore({ videoTrackList, selectVideoTrack });
  const provider = document.createElement('test-video-track-player') as TestPlayerProviderElement;
  const menu = createElement(MenuElement);
  const options = createElement(VideoTrackRadioGroupElement);

  provider.setStore(store);

  menu.append(options);
  provider.append(menu);

  if (locale) {
    const i18n = new MediaI18nProviderElement();

    i18n.setAttribute('lang', locale);
    i18n.append(provider);
    document.body.append(i18n);
  } else {
    document.body.append(provider);
  }

  return { menu, options };
}

async function waitForMenu(menu: MenuElement, options?: VideoTrackRadioGroupElement): Promise<void> {
  await menu.updateComplete;
  await options?.updateComplete;

  const group = menu.querySelector<VideoTrackRadioGroupElement>(VideoTrackRadioGroupElement.tagName);

  await group?.updateComplete;

  const items = [...menu.querySelectorAll<MenuRadioItemElement>(MenuRadioItemElement.tagName)];
  const indicators = [...menu.querySelectorAll<MenuItemIndicatorElement>(MenuItemIndicatorElement.tagName)];

  await Promise.all(items.map((item) => item.updateComplete));
  await Promise.all(indicators.map((indicator) => indicator.updateComplete));
}

afterEach(() => {
  resetI18nRegistry();
  document.body.innerHTML = '';
});

describe('VideoTrackRadioGroupElement', () => {
  it('renders video track radio items', async () => {
    const { menu, options } = setup();

    await waitForMenu(menu, options);

    const items = [...menu.querySelectorAll<MenuRadioItemElement>(MenuRadioItemElement.tagName)];

    expect(items.map((item) => item.textContent)).toEqual(['Front', 'Side']);
    await waitForAssertion(() => {
      expect(items.map((item) => item.getAttribute('aria-checked'))).toEqual(['true', 'false']);
    });
  });

  it('renders translated default labels', async () => {
    const { menu, options } = setup({
      locale: 'x-test-video',
      videoTrackList: [
        { id: '0', number: 1, label: '', language: '', selected: true },
        { id: '1', number: 2, kind: 'sign', label: '', language: '', selected: false },
      ],
    });

    await waitForMenu(menu, options);

    registerI18n('x-test-video', {
      'menu.video': 'Bild',
      'menu.trackNumber': 'Spur {number}',
      'menu.signLanguage': 'Gebärdensprache',
    });

    await waitForAssertion(() => {
      const items = [...menu.querySelectorAll<MenuRadioItemElement>(MenuRadioItemElement.tagName)];

      expect(options.getAttribute('aria-label')).toBe('Bild');
      expect(items.map((item) => item.textContent)).toEqual(['Spur 1', 'Gebärdensprache']);
    });
  });

  it('keeps authored track labels literal', async () => {
    registerI18n('x-test-video', { Default: 'Standard', 'menu.video': 'Bild' });
    const { menu, options } = setup({
      locale: 'x-test-video',
      videoTrackList: [
        { id: '0', number: 1, label: 'Default', language: '', selected: true },
        { id: '1', number: 2, label: 'Side', language: '', selected: false },
      ],
    });

    await waitForMenu(menu, options);

    await waitForAssertion(() => {
      expect(options.getAttribute('aria-label')).toBe('Bild');
      const items = [...menu.querySelectorAll<MenuRadioItemElement>(MenuRadioItemElement.tagName)];

      expect(items.map((item) => item.textContent)).toEqual(['Default', 'Side']);
    });
  });

  it('gives items with the same translated name distinct accessible names', async () => {
    registerI18n('x-test-video', {
      'menu.captions': 'Untertitel',
      'menu.subtitles': 'Untertitel',
      'menu.trackPosition': '{label}, {position}',
    });
    const { menu, options } = setup({
      locale: 'x-test-video',
      videoTrackList: [
        { id: '0', number: 1, kind: 'captions', label: '', language: '', selected: true },
        { id: '1', number: 2, kind: 'subtitles', label: '', language: '', selected: false },
        { id: '2', number: 3, label: 'Stage', language: '', selected: false },
      ],
    });

    await waitForMenu(menu, options);

    await waitForAssertion(() => {
      const items = [...menu.querySelectorAll<MenuRadioItemElement>(MenuRadioItemElement.tagName)];

      expect(items.map((item) => item.textContent)).toEqual(['Untertitel', 'Untertitel', 'Stage']);
      expect(items.map((item) => item.getAttribute('aria-label'))).toEqual(['Untertitel, 1', 'Untertitel, 2', null]);
    });
  });

  it('hides with fewer than two tracks', async () => {
    const { menu, options } = setup({
      videoTrackList: [{ id: '0', number: 1, label: 'Front', language: '', selected: true }],
    });

    await waitForMenu(menu, options);

    expect(options.hidden).toBe(true);
    expect(options.getAttribute('data-availability')).toBe('unavailable');
  });

  it('sets the selected video track', async () => {
    const selectVideoTrack = vi.fn();
    const { menu, options } = setup({ selectVideoTrack });

    await waitForMenu(menu, options);

    const item = [...menu.querySelectorAll<MenuRadioItemElement>(MenuRadioItemElement.tagName)].find(
      (candidate) => candidate.value === '1'
    )!;

    item.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

    expect(selectVideoTrack).toHaveBeenCalledWith('1');
  });
});
