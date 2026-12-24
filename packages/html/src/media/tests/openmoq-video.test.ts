import type { OpenMoqSource } from '@videojs/openmoq-video';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { OpenMoqVideo } from '../openmoq-video/adapter';

const SOURCE: OpenMoqSource = { url: 'https://relay.example.com/moq', namespace: 'live/room' };

class TestOpenMoqVideo extends OpenMoqVideo {}

customElements.define('test-openmoq-video', TestOpenMoqVideo);

function createElement(): OpenMoqVideo {
  const element = new TestOpenMoqVideo();

  document.body.append(element);
  return element;
}

describe('OpenMoqVideo', () => {
  beforeEach(() => {
    // Playa needs WebTransport in a secure context and a decoder. A session that never connects keeps the load pending.
    vi.stubGlobal(
      'WebTransport',
      class {
        ready = new Promise(() => {});
        closed = new Promise(() => {});
        close() {}
      }
    );
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('VideoDecoder', class {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it('renders a video and a hidden canvas with no bitmap in the media slot', () => {
    const element = createElement();
    const slot = element.shadowRoot!.querySelector('slot[name="media"]')!;
    const canvas = slot.querySelector<HTMLCanvasElement>('canvas[part="canvas"]')!;

    expect(slot.querySelector('video')).not.toBeNull();
    expect(canvas.hidden).toBe(true);
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });

  it('hides a hidden surface with an important template rule, which a page ::part(canvas) display cannot beat', () => {
    const element = createElement();
    const css = element.shadowRoot!.querySelector('style')!.textContent!;
    const canvas = element.shadowRoot!.querySelector('canvas')!;

    expect(css.replace(/\s+/g, ' ')).toContain('video[hidden], canvas[hidden] { display: none !important; }');
    expect(canvas.style.display).toBe('');
  });

  it('takes source as a property and the relay URL from the src attribute', () => {
    const element = createElement();

    element.source = SOURCE;

    expect(element.adapter.source).toBe(SOURCE);
    expect(element.hasAttribute('source')).toBe(false);

    element.setAttribute('src', 'https://other.example.com/moq');

    expect(element.adapter.src).toBe('https://other.example.com/moq');
  });

  it('turns reconnect on and off with the reconnect attribute', () => {
    const element = createElement();

    element.setAttribute('reconnect', '');

    expect(element.adapter.reconnect).toBe(true);

    element.removeAttribute('reconnect');

    expect(element.adapter.reconnect).toBe(false);
  });

  it('passes reconnect options set as a property to the adapter as-is, without an attribute', () => {
    const element = createElement();
    const options = { attempts: 3 };

    element.reconnect = options;

    expect(element.adapter.reconnect).toBe(options);
    expect(element.reconnect).toBe(options);
    expect(element.hasAttribute('reconnect')).toBe(false);
  });

  it('keeps the reconnect attribute off the video', () => {
    const element = createElement();

    element.setAttribute('reconnect', '');

    expect(element.shadowRoot!.querySelector('video')!.hasAttribute('reconnect')).toBe(false);
  });

  it('loads on its own video and canvas once it has a source', () => {
    const element = createElement();
    const onLoadStart = vi.fn();

    element.addEventListener('loadstart', onLoadStart);
    element.source = SOURCE;

    return vi.waitFor(() => {
      expect(onLoadStart).toHaveBeenCalledOnce();
      expect(element.adapter.engine).not.toBeNull();
    });
  });

  it('loads on a slotted video without a canvas of its own', async () => {
    const element = createElement();
    const video = document.createElement('video');
    const onLoadStart = vi.fn();

    video.slot = 'media';
    element.append(video);
    element.addEventListener('loadstart', onLoadStart);
    element.source = SOURCE;

    await vi.waitFor(() => expect(element.adapter.engine).not.toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(element.adapter.target).toBe(video);
    expect(onLoadStart).toHaveBeenCalledOnce();
  });

  it('keeps the stream when an equal source is set again as a new object', async () => {
    const element = createElement();
    const onLoadStart = vi.fn();
    const onEmptied = vi.fn();

    element.addEventListener('loadstart', onLoadStart);
    element.addEventListener('emptied', onEmptied);
    element.source = SOURCE;
    await vi.waitFor(() => expect(element.adapter.engine).not.toBeNull());

    const engine = element.adapter.engine;

    element.source = { ...SOURCE };
    element.setAttribute('src', SOURCE.url);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(element.adapter.engine).toBe(engine);
    expect(onLoadStart).toHaveBeenCalledOnce();
    expect(onEmptied).not.toHaveBeenCalled();
  });

  it('releases the stream when removed from the document', async () => {
    const element = createElement();

    element.source = SOURCE;
    await vi.waitFor(() => expect(element.adapter.engine).not.toBeNull());

    element.remove();
    await Promise.resolve();

    expect(element.adapter.engine).toBeNull();
  });
});
