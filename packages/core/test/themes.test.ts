import { describe, expect, it } from 'vitest';

import {
  builtInThemes,
  checkThemeBlue,
  checkThemeContrast,
  exportTheme,
  newThemeId,
  parseThemeText,
  resolveTheme,
  themeCss,
  themeStylesheet,
  validateTheme,
} from '../src/themes';
import type { ThemeVars } from '../src/themes';

const ok = { format: 1 as const, name: 'Mine' };

describe('built-in themes', () => {
  it.each(builtInThemes.map((t) => [t.id, t] as const))(
    '%s passes the schema and AA',
    (_id, theme) => {
      expect(checkThemeContrast(theme)).toEqual([]);
      expect(validateTheme(JSON.parse(exportTheme(theme))).ok).toBe(true);
    },
  );

  it('have unique ids, the default first', () => {
    expect(builtInThemes[0]?.id).toBe('default');
    expect(new Set(builtInThemes.map((t) => t.id)).size).toBe(builtInThemes.length);
  });
});

describe('the schema', () => {
  it('accepts the smallest theme and lowercases colours', () => {
    const result = validateTheme({ ...ok, dark: { primary: '#2F6FE0' } });
    expect(result).toEqual({ ok: true, theme: { ...ok, dark: { primary: '#2f6fe0' } } });
  });

  it('refuses a missing name, a wrong format and an unknown font', () => {
    const result = validateTheme({ format: 2, font: 'Comic Sans' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toEqual(
      expect.arrayContaining([
        { kind: 'badValue', path: 'format' },
        { kind: 'badValue', path: 'name' },
        { kind: 'badValue', path: 'font' },
      ]),
    );
  });

  it('refuses unknown keys at the top and inside a palette', () => {
    const result = validateTheme({ ...ok, css: 'body{}', dark: { 'chart-1': '#000000' } });
    expect(result).toEqual({
      ok: false,
      problems: expect.arrayContaining([
        { kind: 'unknownKey', path: 'css' },
        { kind: 'unknownKey', path: 'dark.chart-1' },
      ]),
    });
  });

  it('refuses names with control characters or angle brackets, and over-long names', () => {
    for (const name of ['a\u0000b', '<script>', 'x'.repeat(61), '   '])
      expect(validateTheme({ ...ok, name }).ok).toBe(false);
  });

  it('refuses a non-object', () => {
    expect(validateTheme([]).ok).toBe(false);
    expect(validateTheme('theme').ok).toBe(false);
  });
});

describe('CSS injection', () => {
  const attempts = [
    'red',
    '#fff',
    '#0000000',
    '#000000;}body{display:none',
    '#000000 !important',
    'url(https://evil.example/x.png)',
    'var(--primary)',
    'expression(alert(1))',
    '#00000\\0',
    '#000000</style><script>alert(1)</script>',
  ];

  it.each(attempts)('refuses %j as a colour', (value) => {
    const result = validateTheme({ ...ok, dark: { background: value } });
    expect(result).toEqual({
      ok: false,
      problems: [{ kind: 'badColor', path: 'dark.background' }],
    });
  });

  it('refuses a selector or a font stack in place of a name from the list', () => {
    expect(validateTheme({ ...ok, font: 'x; } * { background: url(a)' }).ok).toBe(false);
    expect(validateTheme({ ...ok, corners: '0px' }).ok).toBe(false);
    expect(validateTheme({ ...ok, density: 2 }).ok).toBe(false);
    expect(validateTheme({ ...ok, '}body{': '#000000' }).ok).toBe(false);
  });

  it('themeCss re-checks stored variables and refuses anything that is not a plain value', () => {
    const good = resolveTheme(builtInThemes[1]!);
    expect(themeCss(good)).toContain('--background:#000000;');
    const tamper = (patch: Partial<ThemeVars>) => themeCss({ ...good, ...patch });
    expect(tamper({ base: { '--font-sans': 'x;}body{display:none' } })).toBeNull();
    expect(tamper({ base: { '--font-sans': 'url(x)' } })).toBeNull();
    expect(tamper({ base: { '--font-sans': "u\\72l('x')" } })).toBeNull();
    expect(tamper({ dark: { 'body{color': 'red' } })).toBeNull();
    expect(tamper({ light: { '--x': '</style><script>' } })).toBeNull();
    expect(tamper({ base: { '--font-sans': '"Noto' } })).toBeNull();
    expect(tamper({ base: { '--font-sans': '"Noto Sans", serif' } })).toContain('"Noto Sans"');
    expect(tamper({ scale: 40 })).toBeNull();
    expect(themeCss({ ...good, scale: '1' })).toBeNull();
    expect(themeCss(null)).toBeNull();
    expect(themeCss({ base: {}, dark: {}, light: null, scale: 1 })).toBeNull();
  });
});

describe('contrast', () => {
  it('refuses a theme under AA and says which pair, in which variant, and by how much', () => {
    const result = validateTheme({ ...ok, light: { mutedForeground: '#bbbbbb' } });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toContainEqual({
      kind: 'contrast',
      variant: 'light',
      foreground: 'mutedForeground',
      background: 'background',
      ratio: 1.92,
      minimum: 4.5,
    });
    expect(result.problems.every((p) => p.kind === 'contrast' && p.variant === 'light')).toBe(true);
  });

  it('holds control edges to 3:1', () => {
    const result = validateTheme({ ...ok, dark: { inputBorder: '#2a2a35' } });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toContainEqual(
      expect.objectContaining({ foreground: 'inputBorder', background: 'background', minimum: 3 }),
    );
  });
});

describe('one blue primary', () => {
  it('accepts a lighter, darker or slightly shifted blue', () => {
    for (const primary of ['#1d4ed8', '#2f6fe0', '#0b5cad', '#4f46e5'])
      expect(checkThemeBlue({ ...ok, light: { primary }, dark: { info: primary } })).toEqual([]);
  });

  it('refuses an orange, green or grey primary or info', () => {
    expect(validateTheme({ ...ok, light: { primary: '#b45309' } })).toEqual({
      ok: false,
      problems: [{ kind: 'notBlue', path: 'light.primary' }],
    });
    expect(validateTheme({ ...ok, light: { info: '#15803d' } }).ok).toBe(false);
    expect(validateTheme({ ...ok, dark: { primary: '#3d4250' } }).ok).toBe(false);
  });
});

describe('import and export', () => {
  it('round-trips a theme through its file', () => {
    const theme = builtInThemes.find((t) => t.id === 'warm')!;
    const text = exportTheme(theme);
    expect(text).not.toContain('"id"');
    expect(text).not.toContain('builtIn');
    const back = parseThemeText(text);
    expect(back.ok && back.theme.name).toBe('Warm');
  });

  it('drops an id or built-in flag carried in a file', () => {
    const back = parseThemeText(JSON.stringify({ ...ok, id: 'default', builtIn: true }));
    expect(back).toEqual({ ok: true, theme: ok });
  });

  it('says when the text is not JSON or is too large', () => {
    expect(parseThemeText('{ name: ')).toEqual({ ok: false, problems: [{ kind: 'json' }] });
    expect(parseThemeText(' '.repeat(20_001))).toEqual({
      ok: false,
      problems: [{ kind: 'tooLarge' }],
    });
  });

  it('gives imported themes ids that do not clash', () => {
    expect(newThemeId('My Theme!', [])).toBe('custom-my-theme');
    expect(newThemeId('My Theme', ['custom-my-theme'])).toBe('custom-my-theme-2');
    expect(newThemeId('ગુજરાતી', [])).toBe('custom-theme');
  });
});

describe('resolved variables and the stylesheet', () => {
  it('carries only what the theme sets, so defaults stay with tokens.css', () => {
    const vars = resolveTheme({ ...ok, dark: { primary: '#1d4ed8' } });
    expect(vars).toEqual({ base: {}, dark: { '--primary': '#1d4ed8' }, light: {}, scale: 1 });
  });

  it('maps the font, corners and density names onto values', () => {
    const vars = resolveTheme({ ...ok, font: 'gujarati', corners: 'square', density: 'large' });
    expect(vars.base['--font-sans']).toContain('Noto Sans Gujarati');
    expect(vars.base['--radius-sm']).toBe('2px');
    expect(vars.scale).toBe(1.25);
  });

  it('outranks tokens.css, keeps dark and light rules apart, and scales simple mode on top', () => {
    const css = themeStylesheet({
      ...ok,
      density: 'comfortable',
      dark: { card: '#101010' },
      light: { card: '#fafafa' },
    });
    expect(css).toContain(":root:root:root[data-theme='dark']{--card:#101010;}");
    expect(css).toContain(
      "@media not (prefers-color-scheme: light){:root:root:root:not([data-theme='light']){--card:#101010;}}",
    );
    expect(css).toContain(":root:root:root[data-theme='light']{--card:#fafafa;}");
    expect(css).toContain(
      "@media (prefers-color-scheme: light){:root:root:root:not([data-theme='dark']){--card:#fafafa;}}",
    );
    expect(css).toContain(':root:root:root{font-size:112.5%}');
    expect(css).toContain(":root:root:root[data-mode='simple']{font-size:140.625%}");
    expect(themeStylesheet(ok)).toBe('');
  });
});

describe('the example in docs/themes', () => {
  it('imports', async () => {
    const { readFile } = await import('node:fs/promises');
    const text = await readFile(
      new URL('../../../docs/themes/dusk.renaissance-theme.json', import.meta.url),
      'utf8',
    );
    expect(parseThemeText(text)).toMatchObject({ ok: true, theme: { name: 'Dusk' } });
  });
});
