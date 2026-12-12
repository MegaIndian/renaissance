import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { SegmentedControl, radioTarget } from './SegmentedControl';

const options = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta' },
  { value: 'c', label: 'Gamma' },
] as const;

function Live({ onChange }: { onChange?: (v: string) => void }) {
  const [value, setValue] = useState<'a' | 'b' | 'c'>('b');
  return (
    <SegmentedControl
      label="Letters"
      value={value}
      options={options}
      onChange={(v) => {
        setValue(v);
        onChange?.(v);
      }}
    />
  );
}

describe('radioTarget', () => {
  it('wraps the arrows at the ends and takes Home and End', () => {
    expect(radioTarget('ArrowRight', 2, 3)).toBe(0);
    expect(radioTarget('ArrowDown', 0, 3)).toBe(1);
    expect(radioTarget('ArrowLeft', 0, 3)).toBe(2);
    expect(radioTarget('ArrowUp', 2, 3)).toBe(1);
    expect(radioTarget('Home', 2, 3)).toBe(0);
    expect(radioTarget('End', 0, 3)).toBe(2);
    expect(radioTarget('Tab', 0, 3)).toBeNull();
    expect(radioTarget('ArrowRight', 0, 0)).toBeNull();
  });
});

describe('SegmentedControl', () => {
  it('is one Tab stop, the chosen option', () => {
    render(<Live />);
    const radios = screen.getAllByRole('radio');
    expect(radios.map((r) => r.tabIndex)).toEqual([-1, 0, -1]);
  });

  it('moves focus and the choice with the arrows, Home and End', () => {
    const onChange = vi.fn();
    render(<Live onChange={onChange} />);
    const [alpha, beta, gamma] = screen.getAllByRole('radio') as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    beta.focus();
    fireEvent.keyDown(beta, { key: 'ArrowRight' });
    expect(gamma).toHaveFocus();
    expect(gamma).toHaveAttribute('aria-checked', 'true');
    fireEvent.keyDown(gamma, { key: 'ArrowRight' });
    expect(alpha).toHaveFocus();
    expect(alpha).toHaveAttribute('aria-checked', 'true');
    fireEvent.keyDown(alpha, { key: 'End' });
    expect(gamma).toHaveFocus();
    fireEvent.keyDown(gamma, { key: 'Home' });
    expect(alpha).toHaveFocus();
    expect(onChange.mock.calls.map(([v]) => v)).toEqual(['c', 'a', 'c', 'a']);
    expect(screen.getAllByRole('radio').map((r) => r.tabIndex)).toEqual([0, -1, -1]);
  });

  it('counts from the option last asked for when the parent has not drawn it yet', () => {
    const onChange = vi.fn();
    // The parent takes its time (a URL update): the value drawn stays 'a'.
    render(<SegmentedControl label="Letters" value="a" options={options} onChange={onChange} />);
    const [alpha, , gamma] = screen.getAllByRole('radio') as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    alpha.focus();
    fireEvent.keyDown(alpha, { key: 'End' });
    fireEvent.keyDown(gamma, { key: 'Home' });
    expect(onChange.mock.calls.map(([v]) => v)).toEqual(['c', 'a']);
  });

  it('leaves modified keys and other keys alone', () => {
    const onChange = vi.fn();
    render(<Live onChange={onChange} />);
    const beta = screen.getByRole('radio', { name: 'Beta' });
    fireEvent.keyDown(beta, { key: 'ArrowRight', shiftKey: true });
    fireEvent.keyDown(beta, { key: 'a' });
    expect(onChange).not.toHaveBeenCalled();
  });
});
