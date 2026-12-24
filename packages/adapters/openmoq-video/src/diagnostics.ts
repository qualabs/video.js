import { Player, type PlayerOptions } from '@openmoq/playa';
import { isUndefined } from '@videojs/utils/predicate';

// Copied from videojs/video.js#9985 (`packages/media/src/core/types.ts`); import it from `@videojs/media` once it merges.
export interface MediaDiagnostic {
  id: string;
  label: string;
  value: string;
  copy?: boolean | string | undefined;
}

type Engine = Pick<Player['diagnosticSource'], 'on' | 'diagnosticSnapshot' | 'readyStateLabel'>;

type Connection = ReturnType<Engine['diagnosticSnapshot']>['connections'][number]['connection'];

interface PlayaPlayer {
  readonly state: Player['state'];
  readonly activeMediaType: Player['activeMediaType'];
  readonly diagnosticSource: Engine;
}

interface Session {
  state: 'connecting' | 'established' | 'closed';
  draft?: Connection['draftVersion'] | undefined;
  transport?: NonNullable<Connection['transportInfo']> | undefined;
  closeCode?: number | undefined;
  closeReason?: string | undefined;
}

interface Refusal {
  trackName: string;
  errorCode: bigint;
  reason: string;
}

/** Debug facts about one Playa `Player`: what it reports on demand, plus the session events it emits. */
export class PlayaDiagnostics {
  readonly #player: PlayaPlayer;
  readonly #source: Pick<PlayerOptions, 'url' | 'namespace'>;
  #session: Session | null = null;
  #refusals: Refusal[] = [];

  constructor(player: PlayaPlayer, source: Pick<PlayerOptions, 'url' | 'namespace'>) {
    this.#player = player;
    this.#source = source;
  }

  subscribe(): (() => void)[] {
    const engine = this.#player.diagnosticSource;

    return [
      engine.on('session_connecting', () => this.#onSessionConnecting()),
      engine.on('session_established', () => this.#onSessionEstablished(engine)),
      engine.on('session_closed', ({ error, reason }) => this.#onSessionClosed(error, reason)),
      engine.on('track_subscribe_failed', (refusal) => this.#onSubscribeFailed(refusal)),
    ];
  }

  read(): MediaDiagnostic[] {
    const player = this.#player;
    const { tracks, subscriptions } = player.diagnosticSource.diagnosticSnapshot();
    const { transport, decoder } = Player.checkSupport();
    const { url, namespace } = this.#source;
    const session = this.#session;
    const rows: MediaDiagnostic[] = [];

    // A refusal is dropped for good once its track is subscribed, so a track switched away from is not refused again.
    this.#refusals = this.#refusals.filter(({ trackName }) => !subscriptions.some(({ name }) => name === trackName));

    const refusals = this.#refusals;
    const active = `${subscriptions.length} active`;

    if (url) rows.push({ id: 'relay', label: 'Relay', value: formatRelay(url), copy: true });

    if (namespace) rows.push({ id: 'namespace', label: 'Namespace', value: namespace, copy: true });

    if (!isUndefined(session?.draft)) rows.push({ id: 'draft', label: 'Draft', value: `draft-${session.draft}` });

    if (session?.transport) {
      rows.push({ id: 'transport', label: 'Transport', value: formatTransport(session.transport) });
    }

    if (session) {
      rows.push({
        id: 'session',
        label: 'Session',
        value: withError(session.state, session.closeCode, session.closeReason),
      });
    }

    rows.push(
      { id: 'playa', label: 'Playa', value: formatPlaya(Player.version, player.activeMediaType) },
      { id: 'player', label: 'Player', value: `${player.state} · ${player.diagnosticSource.readyStateLabel}` },
      { id: 'support', label: 'Support', value: `${transport} · ${decoder}` },
      { id: 'catalog', label: 'Catalog', value: formatCatalog(tracks) },
      {
        id: 'subscriptions',
        label: 'Subscriptions',
        value: refusals.length ? `${active} · ${refusals.length} refused` : active,
      },
      ...refusals.map(({ trackName, errorCode, reason }) => ({
        id: `refused:${trackName}`,
        label: 'Refused',
        value: withError(trackName, errorCode, reason),
      }))
    );

    return rows;
  }

  #onSessionConnecting(): void {
    this.#session = { state: 'connecting' };
  }

  // Playa lists the connection before it connects, holding the configured draft until then, so the negotiated draft and
  // transport are read once the session is established.
  #onSessionEstablished(engine: Engine): void {
    const connection = engine.diagnosticSnapshot().connections[0]?.connection;

    this.#session = {
      state: 'established',
      draft: connection?.draftVersion,
      transport: connection?.transportInfo ?? undefined,
    };
  }

  #onSessionClosed(closeCode: number | undefined, closeReason: string | undefined): void {
    this.#session = { ...this.#session, state: 'closed', closeCode, closeReason };
  }

  #onSubscribeFailed({ trackName, errorCode, reason }: Refusal): void {
    this.#refusals = [
      ...this.#refusals.filter((refusal) => refusal.trackName !== trackName),
      { trackName, errorCode, reason },
    ];
  }
}

function formatRelay(url: string): string {
  if (!URL.canParse(url)) return url;

  const { protocol, host, pathname } = new URL(url);

  return `${protocol}//${host}${pathname}`;
}

function formatTransport({ kind, protocol }: { kind: string; protocol: string | null }): string {
  return protocol ? `${kind} · ${protocol}` : kind;
}

function withError(value: string, code: number | bigint | undefined, reason: string | undefined): string {
  const error = [isUndefined(code) ? '' : String(code), reason].filter(Boolean).join(': ');

  return error ? `${value} (${error})` : value;
}

function formatPlaya(version: string, activeMediaType: Player['activeMediaType']): string {
  switch (activeMediaType) {
    case 'video':
      return `${version} · MSE (<video>)`;
    case 'canvas':
      return `${version} · WebCodecs (<canvas>)`;
    default:
      return version;
  }
}

function formatCatalog(tracks: readonly { mediaType: string | null }[]): string {
  const roles = new Map<string, number>();

  for (const { mediaType } of tracks) {
    if (mediaType) roles.set(mediaType, (roles.get(mediaType) ?? 0) + 1);
  }

  const count = `${tracks.length} ${tracks.length === 1 ? 'track' : 'tracks'}`;
  const byRole = [...roles].map(([role, total]) => `${total} ${role}`).join(', ');

  return byRole ? `${count} (${byRole})` : count;
}
