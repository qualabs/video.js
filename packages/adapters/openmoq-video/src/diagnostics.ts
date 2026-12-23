import type { Player } from '@openmoq/playa';
import { isUndefined } from '@videojs/utils/predicate';

export function formatRelay(url: string): string {
  if (!URL.canParse(url)) return url;

  const { protocol, host, pathname } = new URL(url);

  return `${protocol}//${host}${pathname}`;
}

export function formatTransport({ kind, protocol }: { kind: string; protocol: string | null }): string {
  return protocol ? `${kind} · ${protocol}` : kind;
}

export function withError(value: string, code: number | bigint | undefined, reason: string | undefined): string {
  const error = [isUndefined(code) ? '' : String(code), reason].filter(Boolean).join(': ');

  return error ? `${value} (${error})` : value;
}

export function formatPlaya(version: string, activeMediaType: Player['activeMediaType']): string {
  switch (activeMediaType) {
    case 'video':
      return `${version} · MSE (<video>)`;
    case 'canvas':
      return `${version} · WebCodecs (<canvas>)`;
    default:
      return version;
  }
}

export function formatCatalog(tracks: readonly { mediaType: string | null }[]): string {
  const roles = new Map<string, number>();

  for (const { mediaType } of tracks) {
    if (mediaType) roles.set(mediaType, (roles.get(mediaType) ?? 0) + 1);
  }

  const count = `${tracks.length} ${tracks.length === 1 ? 'track' : 'tracks'}`;
  const byRole = [...roles].map(([role, total]) => `${total} ${role}`).join(', ');

  return byRole ? `${count} (${byRole})` : count;
}
