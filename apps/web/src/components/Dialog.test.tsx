import { act, fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';

import { renderWithI18n } from '../test/render';
import { Dialog } from './Dialog';

/** An opener and its dialog; `tick` renders the parent again with a new onClose, as a playing song does. */
function Harness({ fields = true }: { fields?: boolean }) {
  const [open, setOpen] = useState(false);
  const [, setTick] = useState(0);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <button type="button" onClick={() => setTick((n) => n + 1)}>
        Tick
      </button>
      {open ? (
        <Dialog title="Pick" onClose={() => setOpen(false)}>
          {fields ? (
            <>
              <input aria-label="Name" />
              <button type="button">Save</button>
            </>
          ) : (
            <p>Words only</p>
          )}
        </Dialog>
      ) : null}
    </div>
  );
}

const overlay = (): HTMLElement => screen.getByRole('dialog').parentElement as HTMLElement;

describe('Dialog', () => {
  it('focuses the first field, and keeps focus where the user put it while the parent renders again', () => {
    renderWithI18n(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus();
    const save = screen.getByRole('button', { name: 'Save' });
    save.focus();
    act(() => {
      // Not a click: that would move focus. The parent renders again.
      screen.getByRole('button', { name: 'Tick', hidden: true }).click();
    });
    expect(save).toHaveFocus();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it.each(['escape', 'close button', 'outside'] as const)(
    'gives focus back to the opener when closed with %s',
    (how) => {
      renderWithI18n(<Harness />);
      const opener = screen.getByRole('button', { name: 'Open' });
      opener.focus();
      fireEvent.click(opener);
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      if (how === 'escape') fireEvent.keyDown(document, { key: 'Escape' });
      if (how === 'close button') fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      if (how === 'outside') {
        const event = fireEvent.mouseDown(overlay());
        // The press itself must not move focus to the page.
        expect(event).toBe(false);
      }
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(opener).toHaveFocus();
    },
  );

  it('a press inside the card does not close it', () => {
    renderWithI18n(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    fireEvent.mouseDown(screen.getByRole('textbox', { name: 'Name' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('with nothing to act on, focuses the card itself, titled and modal', () => {
    renderWithI18n(<Harness fields={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    const dialog = screen.getByRole('dialog', { name: 'Pick' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveFocus();
  });
});
