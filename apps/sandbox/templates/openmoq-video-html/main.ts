// <openmoq-video> on a MoQ relay, by default the local `examples/node-relay` of moq-playa.
// http://localhost:5173/openmoq-video-html/
//
// Query params prefill the form, and `ns` connects at once:
//   url=<relay URL>   Defaults to https://127.0.0.1:4433/moq.
//   ns=<namespace>    Defaults to `demo`, the namespace node-relay serves.
//   v=<draft>         MOQT draft version. Defaults to 18, which node-relay needs.
//   hash=<hex>        SHA-256 of a self-signed relay certificate, as printed by node-relay's `gen-cert`.
//   dvr               Shows a time slider and the live window in the status line, for a stream with a media timeline.
//   warm              Starts from the newest group's first object instead of the next group.
//   debug             Shows the debug overlay below the player.
//   stats             Opens the stats panel on load.
import '@app/styles.css';
import './player';
import '@videojs/html/live-video/skin';
import '@videojs/html/live-video/skin.css';
import '@videojs/html/media/openmoq-video';
import '@videojs/html/ui/time';
import '@videojs/html/ui/time-slider';
import '@videojs/html/ui/slider-track';
import '@videojs/html/ui/slider-buffer';
import '@videojs/html/ui/slider-fill';
import '@videojs/html/ui/slider-thumb';
import { OpenMoqCatalogPanelElement, OpenMoqDebugOverlayElement } from '@app/shared/html/openmoq-debug';
import { toPlayaDiagnostics, toPlayaFigureDiagnostics } from '@app/shared/openmoq/playa-diagnostics';
import type { OpenMoqSource } from '@videojs/html/media/openmoq-video';

import type { OpenMoqVideoPlayerElement } from './player';

const DEFAULTS = { url: 'https://127.0.0.1:4433/moq', ns: 'demo', v: '18', hash: '' };
const DRAFTS: readonly Draft[] = [14, 16, 18, 22];
const html = String.raw;

type Draft = NonNullable<OpenMoqSource['draftVersion']>;

customElements.define(OpenMoqDebugOverlayElement.tagName, OpenMoqDebugOverlayElement);
customElements.define(OpenMoqCatalogPanelElement.tagName, OpenMoqCatalogPanelElement);

const form = document.querySelector<HTMLFormElement>('#connect')!;
const status = document.querySelector<HTMLElement>('#status')!;
const media = document.querySelector('openmoq-video')!;
const player = document.querySelector<OpenMoqVideoPlayerElement>('openmoq-video-player')!;
const params = new URLSearchParams(location.search);
const dvr = params.has('dvr');
let lastEvent = 'Not connected.';

function field(name: string): HTMLInputElement | HTMLSelectElement {
  return form.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`)!;
}

function hexToBuffer(hex: string): ArrayBuffer {
  const bytes = hex.replace(/[^0-9a-f]/gi, '').match(/../g) ?? [];

  return new Uint8Array(bytes.map((byte) => Number.parseInt(byte, 16))).buffer;
}

function findDraft(value: string): Draft | undefined {
  return DRAFTS.find((draft) => `${draft}` === value);
}

function showDebug(): void {
  const toggle = document.querySelector<HTMLButtonElement>('#debug')!;

  document.querySelector('openmoq-video-player')!.insertAdjacentHTML(
    'beforeend',
    html`
      <openmoq-debug-overlay class="mt-4 flex flex-col gap-4 rounded border bg-white p-4 text-sm">
        <openmoq-catalog-panel class="flex flex-col gap-4"></openmoq-catalog-panel>
      </openmoq-debug-overlay>
    `
  );
  const overlay = document.querySelector<OpenMoqDebugOverlayElement>(OpenMoqDebugOverlayElement.tagName)!;

  toggle.hidden = false;
  toggle.addEventListener('click', () => {
    overlay.hidden = !overlay.hidden;
    toggle.ariaPressed = String(!overlay.hidden);
  });
}

function connect(): void {
  const hash = field('hash').value.trim();
  const draftVersion = findDraft(field('v').value);

  media.source = {
    url: field('url').value.trim(),
    namespace: field('ns').value.trim(),
    ...(draftVersion && { draftVersion }),
    ...(hash && { certHash: hexToBuffer(hash) }),
    ...(params.has('warm') && { moqtPlayerConfig: { warmStartCurrentGroup: true } }),
  };
}

function seconds(value: number): string {
  return value.toFixed(1);
}

function showStatus(): void {
  const { seekable } = media;

  status.textContent =
    dvr && seekable.length > 0
      ? `${lastEvent} · seekable [${seconds(seekable.start(0))}–${seconds(seekable.end(0))}] · liveEdgeStart ${seconds(media.liveEdgeStart)} · currentTime ${seconds(media.currentTime)}`
      : lastEvent;
}

for (const [name, fallback] of Object.entries(DEFAULTS)) {
  field(name).value = params.get(name) ?? fallback;
}

if (!findDraft(field('v').value)) {
  console.warn(`Unsupported draft "${params.get('v')}", using ${DEFAULTS.v}.`);
  field('v').value = DEFAULTS.v;
}

for (const type of ['emptied', 'loadstart', 'loadedmetadata', 'play', 'playing', 'pause', 'ended', 'error']) {
  media.addEventListener(type, () => {
    lastEvent = type;
    showStatus();
  });
}

if (dvr) {
  document.querySelector<HTMLElement>('#dvr')!.hidden = false;

  for (const type of ['timeupdate', 'progress', 'seeked']) media.addEventListener(type, showStatus);
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  connect();
});
document.querySelector('#disconnect')!.addEventListener('click', () => {
  media.source = null;
  lastEvent = 'Not connected.';
  showStatus();
});

// The stats panel lists these after its own figures, read from the Playa slices of the debug overlay.
Object.defineProperty(media, 'diagnostics', {
  get: () => [...toPlayaDiagnostics(player.store.state), ...toPlayaFigureDiagnostics(player.store.state)],
});

if (params.has('debug')) showDebug();

if (params.has('stats')) player.store.state.setStatsOpen(true);

// PoC: render-group selection. A plain select drives `videoTracks`; the readout shows what the media lists.
const trackSelect = document.querySelector<HTMLSelectElement>('#video-track')!;
const readout = document.querySelector<HTMLElement>('#tracks')!;

function renderTracks(): void {
  const tracks = [...media.videoTracks];
  const renditions = [...media.videoRenditions].map(
    (rendition) =>
      `${rendition.height}p@${Math.round((rendition.bitrate ?? 0) / 1000)}k${rendition.selected ? ' (pinned)' : ''}${rendition.active ? ' *' : ''}`
  );

  trackSelect.replaceChildren(
    ...tracks.map((track) => new Option(track.label, track.id, track.selected, track.selected))
  );
  trackSelect.disabled = tracks.length < 2;
  readout.textContent = [
    `videoTracks: ${tracks.map((track) => `${track.selected ? '>' : ' '} ${track.label} [${track.kind}]`).join(' | ')}`,
    `videoRenditions: ${renditions.join(', ') || '(none)'}`,
    `audioTracks: ${[...media.audioTracks].map((track) => `${track.enabled ? '>' : ' '} ${track.label}`).join(' | ')}`,
  ].join('\n');
}

trackSelect.addEventListener('change', () => {
  const track = media.videoTracks.getTrackById(trackSelect.value);

  if (track) track.selected = true;
});

for (const list of [media.videoTracks, media.videoRenditions, media.audioTracks]) {
  for (const type of ['addtrack', 'removetrack', 'addrendition', 'removerendition', 'change', 'activechange']) {
    list.addEventListener(type, renderTracks);
  }
}

if (params.has('ns')) connect();
