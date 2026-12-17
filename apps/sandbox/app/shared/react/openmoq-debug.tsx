import { usePlayer } from '@videojs/react';
import { Fragment, type ReactNode } from 'react';

import { type PlayaDebugTable, toPlayaCatalogView } from '../openmoq/playa-catalog-view';
import { selectPlayaStats } from '../openmoq/playa-stats';

export function DebugOverlay({ hidden, children }: { hidden: boolean; children: ReactNode }) {
  return (
    <div
      role="group"
      aria-label="Debug"
      className="flex flex-col gap-4 rounded border bg-white p-4 text-sm"
      hidden={hidden}
    >
      {children}
    </div>
  );
}

export function CatalogPanel() {
  const playaStats = usePlayer(selectPlayaStats);
  if (!playaStats) return null;

  const { current, tracks, subscriptions } = toPlayaCatalogView(playaStats.playaCatalog);

  return (
    <div className="flex flex-col gap-4">
      <h2 className="font-semibold">Catalog and tracks</h2>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4">
        {current.map(({ id, label, value }) => (
          <Fragment key={id}>
            <dt className="text-zinc-500">{label}</dt>
            <dd>{value}</dd>
          </Fragment>
        ))}
      </dl>
      <DebugTable caption="Catalog tracks" table={tracks} />
      <DebugTable caption="Subscriptions" table={subscriptions} />
    </div>
  );
}

function DebugTable({ caption, table: { columns, rows } }: { caption: string; table: PlayaDebugTable }) {
  return (
    <table className="w-full text-left">
      <caption className="text-left font-semibold">{caption}</caption>
      <thead>
        <tr>
          {columns.map((column) => (
            <th key={column} scope="col" className="pr-4 font-normal text-zinc-500">
              {column}
            </th>
          ))}
        </tr>
      </thead>
      <tbody className="font-mono">
        {rows.length ? (
          rows.map(({ id, cells }) => (
            <tr key={id}>
              {cells.map((cell, index) => (
                <td key={columns[index]} className="pr-4">
                  {cell}
                </td>
              ))}
            </tr>
          ))
        ) : (
          <tr>
            <td className="text-zinc-500" colSpan={columns.length}>
              None
            </td>
          </tr>
        )}
      </tbody>
    </table>
  );
}
