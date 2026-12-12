import { describe, expect, it } from 'vitest';

import type { MusicRequest } from '@renaissance/core';

import { createEventBus } from '../src/events/bus.js';
import { forViewer } from '../src/requests/viewer.js';

const request = {
  id: 'r1',
  imports: [
    { name: 'Road trip', profile: 'sahil' },
    { name: 'Private mix', profile: 'mom' },
  ],
} as unknown as MusicRequest;

describe('forViewer', () => {
  it("keeps only the viewer's imports, and none for someone with none", () => {
    expect(forViewer(request, 'sahil').imports).toEqual([{ name: 'Road trip', profile: 'sahil' }]);
    expect('imports' in forViewer(request, 'dad')).toBe(false);
    const plain = { id: 'r2' } as unknown as MusicRequest;
    expect(forViewer(plain, 'sahil')).toBe(plain);
  });

  it('applies to request events on the stream', () => {
    const bus = createEventBus();
    const seen: unknown[] = [];
    bus.subscribe('mom', (e) => seen.push(e));
    bus.publish('mom', { type: 'ready', request });
    expect(seen).toEqual([
      { type: 'ready', request: { id: 'r1', imports: [{ name: 'Private mix', profile: 'mom' }] } },
    ]);
  });
});
