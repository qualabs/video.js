import { PlayerController, type PropertyValues, playerContext, UIElement } from '@videojs/html';
import { escapeHtml } from '@videojs/utils/string';

import { type PlayaDebugTable, toPlayaCatalogView } from '../openmoq/playa-catalog-view';
import { selectPlayaEvents } from '../openmoq/playa-events';
import { selectPlayaStats } from '../openmoq/playa-stats';

const html = String.raw;

export class OpenMoqDebugOverlayElement extends UIElement {
  static readonly tagName = 'openmoq-debug-overlay';

  override connectedCallback(): void {
    super.connectedCallback();
    this.setAttribute('role', 'group');
    this.setAttribute('aria-label', 'Debug');
  }
}

export class OpenMoqCatalogPanelElement extends UIElement {
  static readonly tagName = 'openmoq-catalog-panel';

  readonly #playaStats = new PlayerController(this, playerContext, selectPlayaStats);

  // Playa is sampled every second, and rewriting unchanged markup would drop a text selection.
  #markup = '';

  protected override update(changed: PropertyValues): void {
    super.update(changed);

    const playaStats = this.#playaStats.value;
    if (!playaStats) return;

    // Relay and catalog strings are untrusted, so every value is escaped.
    const { current, tracks, subscriptions } = toPlayaCatalogView(playaStats.playaCatalog);

    const markup = html`
      <h2 class="font-semibold">Catalog and tracks</h2>
      <dl class="grid grid-cols-[auto_1fr] gap-x-4">
        ${current
          .map(
            ({ label, value }) =>
              html`<dt class="text-zinc-500">${escapeHtml(label)}</dt>
                <dd>${escapeHtml(value)}</dd>`
          )
          .join('')}
      </dl>
      ${renderTable('Catalog tracks', tracks)} ${renderTable('Subscriptions', subscriptions)}
    `;
    if (markup === this.#markup) return;

    this.#markup = markup;
    this.innerHTML = markup;
  }
}

// PoC: the newest rows of `playaEvents`, a stand-in for #16's panel.
export class OpenMoqEventLogElement extends UIElement {
  static readonly tagName = 'openmoq-event-log';

  readonly #playaEvents = new PlayerController(this, playerContext, selectPlayaEvents);

  #markup = '';

  protected override update(changed: PropertyValues): void {
    super.update(changed);

    const playaEvents = this.#playaEvents.value?.playaEvents;
    if (!playaEvents) return;

    const lines = playaEvents
      .slice(-40)
      .reverse()
      .map(({ time, source, type, details }) => `${time}ms ${source} ${type} ${JSON.stringify(details)}`);
    const markup = html`
      <h2 class="font-semibold">Events (newest first)</h2>
      <pre class="max-h-80 overflow-auto font-mono text-xs">${escapeHtml(lines.join('\n')) || 'None'}</pre>
    `;
    if (markup === this.#markup) return;

    this.#markup = markup;
    this.innerHTML = markup;
  }
}

function renderTable(caption: string, { columns, rows }: PlayaDebugTable): string {
  const body = rows.length
    ? rows
        .map(
          ({ cells }) =>
            html`<tr>
              ${cells.map((cell) => html`<td class="pr-4">${escapeHtml(cell)}</td>`).join('')}
            </tr>`
        )
        .join('')
    : html`<tr>
        <td class="text-zinc-500" colspan="${columns.length}">None</td>
      </tr>`;

  return html`
    <table class="w-full text-left">
      <caption class="text-left font-semibold">
        ${caption}
      </caption>
      <thead>
        <tr>
          ${columns.map((column) => html`<th scope="col" class="pr-4 font-normal text-zinc-500">${column}</th>`).join('')}
        </tr>
      </thead>
      <tbody class="font-mono">
        ${body}
      </tbody>
    </table>
  `;
}
