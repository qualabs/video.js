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
import '@app/styles.css';
import '@videojs/html/live-video/player';
import '@videojs/html/live-video/skin';
import '@videojs/html/live-video/skin.css';
import '@videojs/html/media/openmoq-video';
import '@videojs/html/ui/time';
import '@videojs/html/ui/time-slider';
import '@videojs/html/ui/slider-track';
import '@videojs/html/ui/slider-buffer';
import '@videojs/html/ui/slider-fill';
import '@videojs/html/ui/slider-thumb';
import type { OpenMoqSource } from '@videojs/html/media/openmoq-video';

const DEFAULTS = { url: 'https://127.0.0.1:4433/moq', ns: 'demo', v: '18', hash: '' };
const DRAFTS: readonly Draft[] = [14, 16, 18, 22];

type Draft = NonNullable<OpenMoqSource['draftVersion']>;

const form = document.querySelector<HTMLFormElement>('#connect')!;
const status = document.querySelector<HTMLElement>('#status')!;
const media = document.querySelector('openmoq-video')!;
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

if (params.has('ns')) connect();
