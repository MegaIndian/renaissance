import { formatDuration } from '@renaissance/core';
import {
  defaultRule,
  isCompleteRule,
  smartFields,
  smartPreset,
  smartPresetKeys,
  smartSorts,
} from '@renaissance/core/smart-playlists';
import type {
  SmartDefinition,
  SmartField,
  SmartPresetKey,
  SmartRule,
  SmartSort,
} from '@renaissance/core/smart-playlists';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useSmartTracks } from '../lib/smart-playlists';
import { Button } from './Button';
import { Chip } from './Chip';
import { Icon } from './Icon';
import { SegmentedControl } from './SegmentedControl';
import { focusRing } from './focus';

const control = `min-h-6 min-w-0 rounded-sm border border-input-border bg-background px-2 py-1.5 text-body text-foreground ${focusRing}`;

/** Simple mode's basic editor offers these fields and sorts; advanced offers them all. */
const simpleFields: readonly SmartField[] = [
  'genre',
  'year',
  'playCount',
  'lastPlayed',
  'favorite',
  'added',
];
const simpleSorts: readonly SmartSort[] = [
  'random',
  'mostPlayed',
  'recentlyAdded',
  'recentlyPlayed',
  'newest',
];

/** The choices of the second box of a rule, one per shape the rule can take. */
type RuleOp =
  | 'is'
  | 'isNot'
  | 'between'
  | 'atLeast'
  | 'atMost'
  | 'before'
  | 'after'
  | 'inLastDays'
  | 'notInLastDays'
  | 'never'
  | 'thisYear'
  | 'yes'
  | 'no'
  | 'contains'
  | 'notContains';

function opsFor(field: SmartField): RuleOp[] {
  switch (field) {
    case 'genre':
      return ['is', 'isNot'];
    case 'year':
      return ['between'];
    case 'playCount':
      return ['atLeast', 'atMost'];
    case 'lastPlayed':
      return ['inLastDays', 'notInLastDays', 'before', 'after', 'thisYear', 'never'];
    case 'favorite':
      return ['yes', 'no'];
    case 'rating':
      return ['atLeast'];
    case 'artist':
    case 'album':
    case 'title':
      return ['contains', 'notContains'];
    case 'added':
      return ['inLastDays'];
  }
}

function opOf(rule: SmartRule): RuleOp {
  return rule.field === 'favorite' ? (rule.value ? 'yes' : 'no') : rule.op;
}

function today(now: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** The rule with another op, keeping the value when the new shape has the same kind of value. */
function withOp(rule: SmartRule, op: RuleOp, now: Date): SmartRule {
  switch (rule.field) {
    case 'genre':
      return { ...rule, op: op as 'is' | 'isNot' };
    case 'playCount':
      return { ...rule, op: op as 'atLeast' | 'atMost' };
    case 'artist':
    case 'album':
    case 'title':
      return { ...rule, op: op as 'contains' | 'notContains' };
    case 'favorite':
      return { field: 'favorite', value: op === 'yes' };
    case 'lastPlayed': {
      if (op === 'never' || op === 'thisYear') return { field: 'lastPlayed', op };
      if (op === 'before' || op === 'after') {
        return { field: 'lastPlayed', op, date: 'date' in rule ? rule.date : today(now) };
      }
      const days = 'days' in rule ? rule.days : 90;
      return { field: 'lastPlayed', op: op as 'inLastDays' | 'notInLastDays', days };
    }
    default:
      return rule;
  }
}

/** A whole number from a field, or undefined while it is empty or not a number. */
function whole(value: string): number | undefined {
  if (value.trim() === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

/**
 * A whole-number box that can be cleared and retyped: the text is its own, and the value goes up only
 * when it is a number of at least `min` (or empty, when `optional`). Leaving the box shows the value
 * in force again.
 */
function NumberField({
  value,
  label,
  min,
  optional = false,
  onChange,
}: {
  value: number | undefined;
  label: string;
  min: number;
  optional?: boolean;
  onChange: (value: number | undefined) => void;
}) {
  const [text, setText] = useState(value === undefined ? '' : String(value));
  const [shown, setShown] = useState(value);
  if (shown !== value) {
    // The value changed from outside (a preset, another op): show it.
    setShown(value);
    if (whole(text) !== value) setText(value === undefined ? '' : String(value));
  }
  return (
    <input
      type="number"
      min={min}
      inputMode="numeric"
      aria-label={label}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        const n = whole(e.target.value);
        if (n === undefined ? optional : n >= min) {
          setShown(n);
          onChange(n);
        }
      }}
      onBlur={() => setText(value === undefined ? '' : String(value))}
      className={`${control} w-24`}
    />
  );
}

/**
 * The smart playlist editor (F17). Simple mode: the presets, a name and a short list of rules that
 * must all match, with the common sorts. Advanced: all or any, every field, every sort. The count
 * under the rules follows each change, from the library this device holds.
 */
export function SmartPlaylistEditor({
  title,
  initial,
  mode,
  genres,
  ratings = false,
  onSave,
  onCancel,
  now = new Date(),
}: {
  title: string;
  initial: SmartDefinition;
  mode: 'simple' | 'advanced';
  genres: readonly string[];
  /** Whether the library carries ratings; the rating rule is offered only then. */
  ratings?: boolean;
  onSave: (definition: SmartDefinition) => void;
  onCancel: () => void;
  now?: Date;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [draft, setDraft] = useState<SmartDefinition>(initial);
  const [preset, setPreset] = useState<SmartPresetKey | null>(null);
  const tracks = useSmartTracks(draft);
  const seconds = tracks.reduce((sum, x) => sum + x.duration, 0);
  const advanced = mode === 'advanced';
  const fields = (advanced ? smartFields : simpleFields).filter((f) => f !== 'rating' || ratings);
  const sorts = advanced ? smartSorts : simpleSorts;
  const complete = draft.rules.every(isCompleteRule);
  const named = draft.name.trim().length > 0;

  const set = (patch: Partial<SmartDefinition>) => setDraft((d) => ({ ...d, ...patch }));
  const setRule = (index: number, rule: SmartRule) =>
    setDraft((d) => ({ ...d, rules: d.rules.map((r, i) => (i === index ? rule : r)) }));

  const applyPreset = (key: SmartPresetKey) => {
    const presetName = t(`smart.preset.${key}`);
    setDraft((d) => {
      // Keep a name the user typed; take the preset's when the name is empty or another preset's.
      const typed =
        d.name.trim() !== '' && !smartPresetKeys.some((k) => t(`smart.preset.${k}`) === d.name);
      return { ...smartPreset(key), name: typed ? d.name : presetName };
    });
    setPreset(key);
  };

  return (
    <form
      className="mx-auto flex max-w-3xl flex-col gap-5"
      aria-labelledby={`${id}-title`}
      onSubmit={(e) => {
        e.preventDefault();
        if (named && complete) onSave({ ...draft, name: draft.name.trim() });
      }}
    >
      <h1 id={`${id}-title`} className="text-heading font-semibold">
        {title}
      </h1>

      <section className="flex flex-col gap-2" aria-labelledby={`${id}-presets`}>
        <h2 id={`${id}-presets`} className="text-label font-medium">
          {t('smart.startFrom')}
        </h2>
        <div className="flex flex-wrap gap-2">
          {smartPresetKeys.map((key) => (
            <Chip key={key} on={preset === key} onClick={() => applyPreset(key)}>
              {t(`smart.preset.${key}`)}
            </Chip>
          ))}
        </div>
      </section>

      <label className="flex flex-col gap-1 text-label font-medium" htmlFor={`${id}-name`}>
        {t('smart.name')}
        <input
          id={`${id}-name`}
          value={draft.name}
          onChange={(e) => set({ name: e.target.value })}
          maxLength={200}
          autoComplete="off"
          className={control}
        />
      </label>

      <section
        className="flex flex-col gap-3 rounded-md border border-border bg-card p-3"
        aria-labelledby={`${id}-rules`}
      >
        <div className="flex flex-wrap items-center gap-2">
          <h2 id={`${id}-rules`} className="text-label font-medium">
            {t('smart.rules')}
          </h2>
          {/* A playlist made with "any" in advanced mode shows the choice in simple mode too. */}
          {advanced || draft.match === 'any' ? (
            <SegmentedControl
              label={t('smart.match')}
              value={draft.match}
              options={[
                { value: 'all', label: t('smart.matchAll') },
                { value: 'any', label: t('smart.matchAny') },
              ]}
              onChange={(match) => set({ match })}
            />
          ) : (
            <span className="text-caption text-muted-foreground">{t('smart.matchAllNote')}</span>
          )}
        </div>
        {draft.rules.length === 0 ? (
          <p className="text-caption text-muted-foreground">{t('smart.noRules')}</p>
        ) : (
          <ol className="flex flex-col gap-2">
            {draft.rules.map((rule, i) => (
              <RuleRow
                key={i}
                index={i}
                rule={rule}
                fields={fields.includes(rule.field) ? fields : [...fields, rule.field]}
                genres={genres}
                now={now}
                onChange={(r) => setRule(i, r)}
                onRemove={() => set({ rules: draft.rules.filter((_, j) => j !== i) })}
              />
            ))}
          </ol>
        )}
        <div>
          <Button
            tone="secondary"
            className="min-h-6 py-1"
            onClick={() =>
              set({
                rules: [
                  ...draft.rules,
                  defaultRule(
                    fields.find((f) => !draft.rules.some((r) => r.field === f)) ?? 'genre',
                    now,
                    genres,
                  ),
                ],
              })
            }
          >
            <Icon name="plus" className="size-3.5" />
            {t('smart.addRule')}
          </Button>
        </div>
      </section>

      <div className="flex flex-wrap gap-4">
        <label className="flex flex-col gap-1 text-label font-medium" htmlFor={`${id}-sort`}>
          {t('smart.sortBy')}
          <select
            id={`${id}-sort`}
            value={draft.sort}
            onChange={(e) => set({ sort: e.target.value as SmartSort })}
            className={control}
          >
            {(sorts.includes(draft.sort) ? sorts : [...sorts, draft.sort]).map((s) => (
              <option key={s} value={s}>
                {t(`smart.sort.${s}`)}
              </option>
            ))}
          </select>
        </label>
        <fieldset className="flex flex-col gap-1">
          <legend className="text-label font-medium">{t('smart.limit')}</legend>
          <div className="flex gap-2">
            <select
              aria-label={t('smart.limitBy')}
              value={draft.limit?.by ?? 'none'}
              onChange={(e) => {
                const by = e.target.value;
                if (by === 'songs' || by === 'minutes') {
                  set({ limit: { by, value: draft.limit?.value ?? (by === 'songs' ? 50 : 60) } });
                } else {
                  const { limit: _drop, ...rest } = draft;
                  setDraft(rest);
                }
              }}
              className={control}
            >
              <option value="none">{t('smart.limitNone')}</option>
              <option value="songs">{t('smart.limitSongs')}</option>
              <option value="minutes">{t('smart.limitMinutes')}</option>
            </select>
            {draft.limit ? (
              <NumberField
                label={t('smart.limitValue')}
                value={draft.limit.value}
                min={1}
                onChange={(n) => {
                  if (n !== undefined && draft.limit)
                    set({ limit: { by: draft.limit.by, value: n } });
                }}
              />
            ) : null}
          </div>
        </fieldset>
      </div>

      <p className="text-body text-muted-foreground" aria-live="polite" role="status">
        {[
          t('library.tracksCount', { count: tracks.length }),
          seconds ? formatDuration(seconds) : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>

      <div className="flex flex-wrap items-center justify-end gap-2">
        {!named || !complete ? (
          <span className="mr-auto text-caption text-muted-foreground">
            {!named ? t('smart.needsName') : t('smart.needsValues')}
          </span>
        ) : null}
        <Button tone="ghost" onClick={onCancel}>
          {t('smart.cancel')}
        </Button>
        <Button type="submit" tone="primary" disabled={!named || !complete}>
          {t('smart.save')}
        </Button>
      </div>
    </form>
  );
}

function RuleRow({
  index,
  rule,
  fields,
  genres,
  now,
  onChange,
  onRemove,
}: {
  index: number;
  rule: SmartRule;
  fields: readonly SmartField[];
  genres: readonly string[];
  now: Date;
  onChange: (rule: SmartRule) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const listId = useId();
  const n = index + 1;
  const ops = opsFor(rule.field);
  const number = (
    value: number | undefined,
    label: string,
    set: (n: number | undefined) => void,
    min = 0,
    optional = false,
  ) => <NumberField value={value} label={label} min={min} optional={optional} onChange={set} />;

  let value: React.ReactNode = null;
  switch (rule.field) {
    case 'genre':
      value = (
        <>
          <input
            aria-label={t('smart.ruleValue', { n })}
            list={listId}
            value={rule.value}
            onChange={(e) => onChange({ ...rule, value: e.target.value })}
            autoComplete="off"
            className={`${control} flex-1`}
          />
          <datalist id={listId}>
            {genres.map((g) => (
              <option key={g} value={g} />
            ))}
          </datalist>
        </>
      );
      break;
    case 'artist':
    case 'album':
    case 'title':
      value = (
        <input
          aria-label={t('smart.ruleValue', { n })}
          value={rule.value}
          onChange={(e) => onChange({ ...rule, value: e.target.value })}
          autoComplete="off"
          className={`${control} flex-1`}
        />
      );
      break;
    case 'year':
      value = (
        <>
          {number(
            rule.from,
            t('smart.yearFrom', { n }),
            (from) => {
              const { from: _f, ...rest } = rule;
              onChange(from === undefined ? rest : { ...rest, from });
            },
            0,
            true,
          )}
          <span className="text-caption text-muted-foreground">{t('smart.and')}</span>
          {number(
            rule.to,
            t('smart.yearTo', { n }),
            (to) => {
              const { to: _t, ...rest } = rule;
              onChange(to === undefined ? rest : { ...rest, to });
            },
            0,
            true,
          )}
        </>
      );
      break;
    case 'playCount':
      value = number(
        rule.value,
        t('smart.ruleValue', { n }),
        (v) => v !== undefined && onChange({ ...rule, value: v }),
      );
      break;
    case 'rating':
      value = number(
        rule.value,
        t('smart.ruleValue', { n }),
        (v) => v !== undefined && onChange({ ...rule, value: Math.min(10, v) }),
      );
      break;
    case 'added':
      value = (
        <>
          {number(
            rule.days,
            t('smart.ruleDays', { n }),
            (v) => v !== undefined && onChange({ ...rule, days: v }),
            1,
          )}
          <span className="text-caption text-muted-foreground">{t('smart.days')}</span>
        </>
      );
      break;
    case 'lastPlayed':
      if ('days' in rule) {
        value = (
          <>
            {number(
              rule.days,
              t('smart.ruleDays', { n }),
              (v) => v !== undefined && onChange({ ...rule, days: v }),
              1,
            )}
            <span className="text-caption text-muted-foreground">{t('smart.days')}</span>
          </>
        );
      } else if ('date' in rule) {
        value = (
          <input
            type="date"
            aria-label={t('smart.ruleDate', { n })}
            value={rule.date}
            onChange={(e) => {
              if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) {
                onChange({ ...rule, date: e.target.value });
              }
            }}
            className={control}
          />
        );
      }
      break;
    case 'favorite':
      break;
  }

  return (
    <li className="flex flex-wrap items-center gap-2" aria-label={t('smart.rule', { n })}>
      <select
        aria-label={t('smart.ruleField', { n })}
        value={rule.field}
        onChange={(e) => onChange(defaultRule(e.target.value as SmartField, now, genres))}
        className={control}
      >
        {fields.map((f) => (
          <option key={f} value={f}>
            {t(`smart.field.${f}`)}
          </option>
        ))}
      </select>
      {ops.length > 1 ? (
        <select
          aria-label={t('smart.ruleOp', { n })}
          value={opOf(rule)}
          onChange={(e) => onChange(withOp(rule, e.target.value as RuleOp, now))}
          className={control}
        >
          {ops.map((op) => (
            <option key={op} value={op}>
              {t(`smart.op.${op}`)}
            </option>
          ))}
        </select>
      ) : (
        <span className="text-caption text-muted-foreground">{t(`smart.op.${ops[0]}`)}</span>
      )}
      {value}
      <Button
        tone="ghost"
        className="ml-auto min-h-6 px-2 py-1"
        aria-label={t('smart.removeRule', { n })}
        onClick={onRemove}
      >
        <Icon name="close" className="size-4" />
      </Button>
    </li>
  );
}
