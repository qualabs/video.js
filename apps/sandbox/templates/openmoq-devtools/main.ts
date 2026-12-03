// Scratch (rafael/devtools-sandbox): <openmoq-video> with Playa DevTools diagnostics and a stats panel.
// http://localhost:5173/openmoq-devtools/?url=...&ns=...   (open it top-level: the bridge refuses iframes)
//
//   url=<relay URL>        Required with ns. Defaults to https://127.0.0.1:4433/moq.
//   ns=<namespace>         Connects at once when present.
//   v=<draft>              MOQT draft version (14, 16, 18, 22). Defaults to 18.
//   hash=<hex>             SHA-256 of a self-signed relay certificate.
//   packaging=cmaf|loc     What the broadcast carries. Defaults to cmaf. Playa picks the path from the catalog; this only
//                          decides whether the <video> is handed to the diagnostics (MSE) or not (LOC draws on a canvas).
//   autoplay=1             Muted play() once the source loads.
//   exposure=production    Diagnostic exposure label. Defaults to development.
import '@app/styles.css';
import '@videojs/html/live-video/player';
import '@videojs/html/live-video/skin';
import '@videojs/html/live-video/skin.css';
import '@videojs/html/media/openmoq-video';
import { DiagnosticRegistry, installDiagnosticBridge } from '@openmoq/devtools';
import { installPlayerDiagnostics, type PlayerDiagnosticsInstallation } from '@openmoq/devtools/player';
import { createStatsSource, type PlayerStatsReport } from '@openmoq/player/diagnostics';
import type { OpenMoqSource } from '@videojs/html/media/openmoq-video';

type Draft = NonNullable<OpenMoqSource['draftVersion']>;
type Packaging = 'cmaf' | 'loc';

const DRAFTS: readonly Draft[] = [14, 16, 18, 22];

const params = new URLSearchParams(location.search);
const media = document.querySelector('openmoq-video')!;
const status = document.querySelector<HTMLElement>('#status')!;
const diagnosticsLine = document.querySelector<HTMLElement>('#diagnostics')!;
const statsView = document.querySelector<HTMLElement>('#stats')!;

const packaging: Packaging = params.get('packaging') === 'loc' ? 'loc' : 'cmaf';
const exposure = params.get('exposure') === 'production' ? 'production' : 'development';
const registry = new DiagnosticRegistry();
const bridge = installDiagnosticBridge(registry);

type Engine = NonNullable<typeof media.engine>;

let engine: Engine | null = null;
let installation: PlayerDiagnosticsInstallation | null = null;
let lastReport: PlayerStatsReport | null = null;
let lastError: string | null = null;

function hexToBuffer(hex: string): ArrayBuffer {
  const bytes = hex.replace(/[^0-9a-f]/gi, '').match(/../g) ?? [];

  return new Uint8Array(bytes.map((byte) => Number.parseInt(byte, 16))).buffer;
}

function sourceFromParams(): OpenMoqSource | null {
  const namespace = params.get('ns');
  if (!namespace) return null;

  const hash = params.get('hash')?.trim();
  const draftVersion = DRAFTS.find((draft) => `${draft}` === (params.get('v') ?? '18'));

  return {
    url: params.get('url') ?? 'https://127.0.0.1:4433/moq',
    namespace,
    ...(draftVersion && { draftVersion }),
    ...(hash && { certHash: hexToBuffer(hash) }),
  };
}

// The adapter creates a new Playa `Player` per source and announces it with `loadstart`, before `load()` connects.
function syncEngine(): void {
  const next = media.engine;
  if (next === engine) return;

  installation?.dispose();
  installation = null;
  engine = next;
  lastReport = null;

  if (!engine) return;

  try {
    installation = installPlayerDiagnostics(engine, {
      registry,
      exposure,
      ...(packaging === 'cmaf' && media.target && { video: media.target }),
    });
  } catch (cause) {
    lastError = `installPlayerDiagnostics failed: ${cause instanceof Error ? cause.message : String(cause)}`;
  }
}

function json(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, v) => (typeof v === 'bigint' ? `${v}n` : v instanceof Map ? Object.fromEntries(v) : v),
    1
  );
}

function renderReport(report: PlayerStatsReport): string {
  const lines: string[] = [];

  for (const entry of [...report.values()].sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id))) {
    const { id, type, ...fields } = entry;

    lines.push(`${type}  [${id}]`);

    for (const [key, value] of Object.entries(fields)) {
      if (key === 'timestamp') continue;

      lines.push(`  ${key}: ${typeof value === 'object' ? json(value).replace(/\s+/g, ' ') : String(value)}`);
    }
  }

  return lines.join('\n');
}

function renderDiagnostics(): void {
  const active = engine?.activeMediaType;
  const actual = active === 'video' ? 'cmaf' : active === 'canvas' ? 'loc' : null;
  const mismatch = actual && actual !== packaging ? ` (catalog played ${actual}: reload with packaging=${actual})` : '';

  diagnosticsLine.textContent = [
    `bridge: installed`,
    `engine: ${engine ? engine.state : 'none'}`,
    `diagnostics: ${installation ? `registered as ${installation.source.sourceId}` : 'not installed'}`,
    `packaging: ${packaging}${mismatch}`,
    ...(lastError ? [`error: ${lastError}`] : []),
  ].join(' · ');
}

async function poll(): Promise<void> {
  syncEngine();

  const current = engine;

  if (current) {
    try {
      const report = await createStatsSource(current.diagnosticSource).getStats();

      if (current === engine) lastReport = report;
    } catch (cause) {
      lastError = `getStats failed: ${cause instanceof Error ? cause.message : String(cause)}`;
    }
  }

  renderDiagnostics();
  statsView.textContent = lastReport ? renderReport(lastReport) : 'No report yet.';
}

for (const type of ['emptied', 'loadstart', 'loadedmetadata', 'play', 'playing', 'pause', 'ended', 'error']) {
  media.addEventListener(type, () => {
    status.textContent = type === 'error' ? `error: ${media.error?.message}` : type;
  });
}

media.addEventListener('loadstart', syncEngine);
media.addEventListener('emptied', syncEngine);

if (params.get('autoplay') === '1') {
  media.addEventListener('loadstart', () => {
    media.muted = true;
    media.play().catch(() => {});
  });
}

setInterval(poll, 1_000);

const source = sourceFromParams();

if (source) media.source = source;

// For headless checks and the console.
Object.assign(globalThis, {
  devtoolsSandbox: { media, registry, bridge, report: () => lastReport, installation: () => installation },
});
