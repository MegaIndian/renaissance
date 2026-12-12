import { describe, expect, it } from 'vitest';

import { stripCommand } from '../src/command';

describe('stripCommand: the title inside a command (F75)', () => {
  it('drops English commands in front', () => {
    expect(stripCommand('play monkeys')).toBe('monkeys');
    expect(stripCommand('Play Monkeys!')).toBe('monkeys');
    expect(stripCommand('can you please play me carefree')).toBe('carefree');
    expect(stripCommand('get me fireman by lil wayne')).toBe('fireman by lil wayne');
    expect(stripCommand('put on sneaky snitch please')).toBe('sneaky snitch');
  });

  it('drops Gujarati verbs after, in Latin letters and in Gujarati script', () => {
    expect(stripCommand('monkeys vagad')).toBe('monkeys');
    expect(stripCommand('Monkeys vagado!')).toBe('monkeys');
    expect(stripCommand('monkeys gaan vagad')).toBe('monkeys');
    expect(stripCommand('mane carefree lavi aapo')).toBe('carefree');
    expect(stripCommand('monkeys વગાડો')).toBe('monkeys');
    expect(stripCommand('મને કેરફ્રી ગીત વગાડો')).toBe('કેરફ્રી');
  });

  it('leaves a title alone, and a lone command word is a title', () => {
    expect(stripCommand('Monkeys Spinning Monkeys')).toBe('monkeys spinning monkeys');
    expect(stripCommand('play')).toBe('play');
    expect(stripCommand('Playground')).toBe('playground');
    expect(stripCommand('')).toBe('');
  });
});
