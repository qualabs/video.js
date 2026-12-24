import { CustomMediaElement, VideoCSSVars } from '@videojs/media/dom';
import { OpenMoqAdapter } from '@videojs/openmoq-video';
import { serializeAttributes } from '@videojs/utils/dom';

import { MediaAttachMixin } from '../../store/media-attach-mixin';

const OpenMoqMediaElement = CustomMediaElement('video', OpenMoqAdapter);

class OpenMoqCustomMediaElement extends OpenMoqMediaElement {
  // Declared here rather than in `static properties`, and read from the base, so that the `reconnect` property keeps
  // reaching the adapter as-is: the generic path would write an options object to the attribute as a string and read
  // it back as `true`.
  static override get observedAttributes(): string[] {
    return [...OpenMoqMediaElement.observedAttributes, 'reconnect'];
  }

  // Playa renders CMAF through the `<video>` and LOC onto the `<canvas>`; the adapter shows the one the catalog picks.
  // `hidden` is important here: an important declaration from the shadow tree beats one in a page's `::part(canvas)`.
  static override getTemplateHTML = (attrs: Record<string, string>): string => /*html*/ `
    <style>
      :host {
        display: contents;
      }

      video,
      canvas {
        display: block;
        width: 100%;
        height: 100%;
        border-radius: var(${VideoCSSVars.borderRadius});
        object-fit: var(${VideoCSSVars.objectFit}, contain);
        object-position: var(${VideoCSSVars.objectPosition}, center);
      }

      video[hidden],
      canvas[hidden] {
        display: none !important;
      }
    </style>
    <slot name="media">
      <video${serializeAttributes(attrs)}></video>
      <canvas part="canvas" hidden width="0" height="0"></canvas>
    </slot>
    <slot></slot>
  `;

  override attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void {
    if (name === 'reconnect') {
      this.adapter.reconnect = newValue !== null;
      return;
    }

    super.attributeChangedCallback(name, oldValue, newValue);
  }
}

export class OpenMoqVideo extends MediaAttachMixin(OpenMoqCustomMediaElement) {}
