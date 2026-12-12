import type { Theme, ThemeProblem } from '@renaissance/core/themes';
import { exportTheme, maxThemeSize } from '@renaissance/core/themes';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  allThemes,
  applyTheme,
  cancelPreview,
  deleteTheme,
  findTheme,
  importTheme,
  previewTheme,
  themesStore,
} from '../lib/themes';
import { toast } from '../lib/toast';
import { useStoreValue } from '../lib/useStore';
import { Button } from './Button';
import { focusRing } from './focus';

/**
 * Settings > Appearance > Themes (F74): pick a theme to preview it on the whole page, then apply or
 * cancel; import one from a file or pasted JSON (refused with the reasons when it fails the format or
 * AA contrast), export any, delete imported ones. Per device. Leaving Settings ends a preview.
 */
export function ThemeSettings() {
  const { t } = useTranslation();
  const state = useStoreValue(themesStore);
  const themes = allThemes(state);
  const shown = state.previewing ?? state.active;
  const [text, setText] = useState('');
  const [problems, setProblems] = useState<ThemeProblem[]>([]);
  const ids = { pick: useId(), paste: useId(), file: useId(), problems: useId() };

  useEffect(() => cancelPreview, []);

  const label = (theme: Theme) =>
    theme.builtIn ? t(`settings.themeNames.${theme.id}`, { defaultValue: theme.name }) : theme.name;

  const apply = (id: string) => {
    const theme = findTheme(id);
    if (!theme) return;
    const previous = applyTheme(id);
    toast(t('settings.themeApplied', { name: label(theme) }), {
      undo: () => {
        applyTheme(previous);
      },
    });
  };

  const runImport = (source: string) => {
    const result = importTheme(source);
    if (!result.ok) {
      setProblems(result.problems);
      return;
    }
    setProblems([]);
    setText('');
    toast(t('settings.themeImported', { name: result.theme.name }));
  };

  const download = (theme: Theme) => {
    const blob = new Blob([exportTheme(theme)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${theme.id}.renaissance-theme.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const remove = (theme: Theme) => {
    const undo = deleteTheme(theme.id);
    toast(t('settings.themeDeleted', { name: theme.name }), { undo });
  };

  const describe = (p: ThemeProblem): string => {
    switch (p.kind) {
      case 'json':
        return t('settings.themeProblemJson');
      case 'tooLarge':
        return t('settings.themeProblemTooLarge');
      case 'unknownKey':
        return t('settings.themeProblemUnknownKey', { path: p.path });
      case 'badColor':
        return t('settings.themeProblemBadColor', { path: p.path });
      case 'badValue':
        return t('settings.themeProblemBadValue', { path: p.path });
      case 'notBlue':
        return t('settings.themeProblemNotBlue', { path: p.path });
      case 'contrast':
        return t('settings.themeProblemContrast', {
          variant:
            p.variant === 'dark' ? t('settings.themeVariantDark') : t('settings.themeVariantLight'),
          foreground: p.foreground,
          background: p.background,
          ratio: p.ratio.toFixed(2),
          minimum: p.minimum,
        });
    }
  };

  const previewing = state.previewing ? findTheme(state.previewing) : undefined;

  return (
    <div className="flex flex-col gap-3">
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-label font-medium">{t('settings.themes')}</legend>
        <p className="text-caption text-muted-foreground">{t('settings.themesHelp')}</p>
        <ul className="flex flex-col divide-y divide-border rounded-sm border border-border">
          {themes.map((theme) => (
            <li key={theme.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
              <label className="flex min-w-0 flex-1 items-center gap-3 text-body">
                <span className="grid size-6 shrink-0 place-items-center">
                  <input
                    type="radio"
                    name={ids.pick}
                    value={theme.id}
                    checked={shown === theme.id}
                    onChange={() => previewTheme(theme.id)}
                    className={`size-4 accent-primary ${focusRing}`}
                  />
                </span>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate font-medium">{label(theme)}</span>
                  <span className="text-caption text-muted-foreground">
                    {theme.id === state.active
                      ? t('settings.themeActive')
                      : theme.builtIn
                        ? t('settings.themeBuiltIn')
                        : t('settings.themeImportedTag')}
                  </span>
                </span>
              </label>
              <Button
                tone="ghost"
                aria-label={t('settings.themeExportNamed', { name: label(theme) })}
                onClick={() => download(theme)}
              >
                {t('settings.themeExport')}
              </Button>
              {theme.builtIn ? null : (
                <Button
                  tone="ghost"
                  aria-label={t('settings.themeDeleteNamed', { name: theme.name })}
                  onClick={() => remove(theme)}
                >
                  {t('settings.themeDelete')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      </fieldset>

      {previewing ? (
        <div
          className="flex flex-wrap items-center gap-2 rounded-sm border border-border bg-background p-3"
          role="status"
        >
          <p className="min-w-0 flex-1 text-body">
            {t('settings.themePreviewing', { name: label(previewing) })}
          </p>
          <Button tone="secondary" onClick={cancelPreview}>
            {t('settings.themeCancel')}
          </Button>
          <Button tone="primary" onClick={() => apply(previewing.id)}>
            {t('settings.themeApply')}
          </Button>
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        <span className="text-label font-medium">{t('settings.themeImport')}</span>
        <label
          className="flex flex-col gap-1 text-caption text-muted-foreground"
          htmlFor={ids.file}
        >
          {t('settings.themeImportFile')}
          <input
            id={ids.file}
            type="file"
            accept="application/json,.json"
            className={`max-w-full text-body text-foreground ${focusRing}`}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              if (file.size > maxThemeSize) setProblems([{ kind: 'tooLarge' }]);
              else file.text().then(runImport, () => setProblems([{ kind: 'json' }]));
            }}
          />
        </label>
        <label
          className="flex flex-col gap-1 text-caption text-muted-foreground"
          htmlFor={ids.paste}
        >
          {t('settings.themeImportPaste')}
          <textarea
            id={ids.paste}
            value={text}
            rows={4}
            spellCheck={false}
            onChange={(e) => setText(e.target.value)}
            aria-describedby={problems.length ? ids.problems : undefined}
            className={`min-w-0 rounded-sm border border-input-border bg-background px-2 py-1.5 font-mono text-body text-foreground ${focusRing}`}
          />
        </label>
        <div>
          <Button tone="secondary" disabled={!text.trim()} onClick={() => runImport(text)}>
            {t('settings.themeImportButton')}
          </Button>
        </div>
        {problems.length ? (
          <div id={ids.problems} role="alert" className="flex flex-col gap-1 text-body">
            <p className="font-medium">{t('settings.themeRefused')}</p>
            <ul className="list-disc ps-5 text-danger">
              {problems.slice(0, 12).map((p, i) => (
                <li key={i}>{describe(p)}</li>
              ))}
            </ul>
          </div>
        ) : null}
        <p className="text-caption text-muted-foreground">{t('settings.themesDevice')}</p>
      </div>
    </div>
  );
}
