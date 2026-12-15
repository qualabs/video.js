const DELAY_SECONDS = 5;

const CASES = [
  {
    name: 'Case 1: two tracks, the second is removed',
    labels: ['Track A', 'Track B'],
    removeIndex: 1,
    steps: 'open Settings, then Audio, with the keyboard. Focus is on "Track A".',
  },
  {
    name: 'Case 2: three tracks, the focused one is removed',
    labels: ['Track A', 'Track B', 'Track C'],
    removeIndex: 2,
    steps: 'open Settings, then Audio, with the keyboard, and press ArrowDown until "Track C" is focused.',
  },
];

function describeFocus(): string {
  let element = document.activeElement;

  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;

  if (!element || element === document.body) return '<body>';

  return `${element.localName}${element.getAttribute('role') ? `[role=${element.getAttribute('role')}]` : ''} "${element.textContent?.trim().slice(0, 30)}"`;
}

/** Render buttons that arm each case and a live readout of the focused element. */
export function mountControls(container: HTMLElement): void {
  const status = document.createElement('p');
  const focus = document.createElement('p');

  container.innerHTML = `
    <p>Each button sets the audio tracks and removes one ${DELAY_SECONDS} s later. Within those seconds, Tab to the
    Settings button, press Enter, ArrowDown to "Audio", press Enter, and then follow the case. When the track is
    removed, focus should stay in the player; it lands on &lt;body&gt; instead.</p>
  `;

  for (const { name, labels, removeIndex, steps } of CASES) {
    const button = document.createElement('button');

    button.type = 'button';
    button.textContent = `${name} (remove in ${DELAY_SECONDS} s)`;
    button.title = `Then ${steps}`;
    button.addEventListener('click', () => {
      window.setAudioTracks(labels);
      status.textContent = `${name}: ${steps} Removing "${labels[removeIndex]}" in ${DELAY_SECONDS} s.`;
      setTimeout(() => {
        window.removeAudioTrackAt(removeIndex);
        status.textContent = `${name}: removed "${labels[removeIndex]}".`;
      }, DELAY_SECONDS * 1000);
    });
    container.append(button, ' ');
  }

  container.append(status, focus);

  const update = () => {
    focus.textContent = `Focused element: ${describeFocus()}`;
  };

  document.addEventListener('focusin', update);
  document.addEventListener('focusout', () => setTimeout(update));
  setInterval(update, 250);
  update();
}
