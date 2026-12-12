import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { emptySmartDefinition } from '@renaissance/core/smart-playlists';
import type { SmartDefinition } from '@renaissance/core/smart-playlists';
import { describe, expect, it, vi } from 'vitest';

import { setLanguage } from '../lib/i18n';
import { signInFake } from '../test/fakes';
import { renderWithI18n } from '../test/render';
import { SmartPlaylistEditor } from './SmartPlaylistEditor';

const now = new Date('2026-12-12T12:00:00Z');

function setup(
  mode: 'simple' | 'advanced',
  initial: SmartDefinition = emptySmartDefinition(),
  ratings = false,
) {
  setLanguage('en');
  signInFake();
  const onSave = vi.fn();
  const onCancel = vi.fn();
  renderWithI18n(
    <SmartPlaylistEditor
      title="New smart playlist"
      initial={initial}
      mode={mode}
      genres={['Contemporary', 'Orchestra']}
      ratings={ratings}
      onSave={onSave}
      onCancel={onCancel}
      now={now}
    />,
  );
  return { onSave, onCancel, user: userEvent.setup() };
}

const status = () => screen.getByRole('status');
const field = (n: number) => screen.getByRole('combobox', { name: `Rule ${n}: what to check` });

describe('SmartPlaylistEditor', () => {
  it('starts with favourites and counts the songs that match, live', async () => {
    const { user } = setup('simple');
    // The fake library has one favourite (Fluffing a Duck, 3:00).
    expect(status()).toHaveTextContent('1 song');
    await user.click(screen.getByRole('button', { name: 'Remove rule 1' }));
    expect(screen.getByText('No rules: every song in your library')).toBeInTheDocument();
    expect(status()).toHaveTextContent('4 songs');
  });

  it('simple mode: the presets fill the rules and the name, all rules must match, fewer fields', async () => {
    const { user, onSave } = setup('simple');
    expect(screen.queryByRole('radiogroup', { name: 'Match' })).not.toBeInTheDocument();
    expect(screen.getByText('Songs that match every rule')).toBeInTheDocument();
    const options = within(field(1))
      .getAllByRole('option')
      .map((o) => o.textContent);
    expect(options).toEqual(['Genre', 'Year', 'Play count', 'Last played', 'Favourite', 'Added']);

    await user.click(screen.getByRole('button', { name: 'Never played' }));
    expect(screen.getByRole('button', { name: 'Never played' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Never played');
    expect(field(1)).toHaveValue('lastPlayed');
    expect(screen.getByRole('combobox', { name: 'Rule 1: how' })).toHaveValue('never');
    // Three fake songs were never played.
    expect(status()).toHaveTextContent('3 songs');

    // A second preset replaces a preset's name, but not one the user typed.
    await user.click(screen.getByRole('button', { name: 'Most played this year' }));
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Most played this year');
    await user.clear(screen.getByRole('textbox', { name: 'Name' }));
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Mine');
    await user.click(screen.getByRole('button', { name: 'Recently added favourites' }));
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Mine');

    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Mine',
        sort: 'recentlyAdded',
        rules: [
          { field: 'favorite', value: true },
          { field: 'added', op: 'inLastDays', days: 90 },
        ],
      }),
    );
  });

  it('will not save without a name or with an empty rule, and says why', async () => {
    const { user, onSave } = setup('simple');
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    expect(screen.getByText('Give it a name to save')).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Jazzy');
    await user.selectOptions(field(1), 'genre');
    await user.clear(screen.getByRole('combobox', { name: 'Rule 1: value' }));
    expect(save).toBeDisabled();
    expect(screen.getByText('Fill in every rule to save')).toBeInTheDocument();
    await user.type(screen.getByRole('combobox', { name: 'Rule 1: value' }), 'orchestra');
    expect(status()).toHaveTextContent('1 song');
    expect(save).toBeEnabled();
    await user.click(save);
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Jazzy',
        rules: [{ field: 'genre', op: 'is', value: 'orchestra' }],
      }),
    );
  });

  it('advanced mode: any rule, every field, a year range, a limit in songs', async () => {
    const { user, onSave } = setup('advanced');
    expect(within(field(1)).getAllByRole('option')).toHaveLength(9);
    expect(within(field(1)).queryByRole('option', { name: 'Rating' })).not.toBeInTheDocument();

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Mix');
    await user.click(screen.getByRole('button', { name: 'Add rule' }));
    // The new rule takes the first field not in use yet.
    expect(field(2)).toHaveValue('genre');
    await user.selectOptions(field(2), 'year');
    await user.clear(screen.getByRole('spinbutton', { name: 'Rule 2: from year' }));
    await user.type(screen.getByRole('spinbutton', { name: 'Rule 2: from year' }), '2014');
    // Favourite (t3) and year ≥ 2014 (t2): all → none; any → two.
    expect(status()).toHaveTextContent('0 songs');
    await user.click(screen.getByRole('radio', { name: 'Any rule' }));
    expect(status()).toHaveTextContent('2 songs');

    await user.selectOptions(screen.getByRole('combobox', { name: 'Limit by' }), 'songs');
    const count = screen.getByRole('spinbutton', { name: 'How many' });
    await user.clear(count);
    await user.type(count, '1');
    expect(status()).toHaveTextContent('1 song');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Order' }), 'mostPlayed');

    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({
      name: 'Mix',
      match: 'any',
      rules: [
        { field: 'favorite', value: true },
        { field: 'year', op: 'between', from: 2014, to: 2026 },
      ],
      sort: 'mostPlayed',
      limit: { by: 'songs', value: 1 },
      seed: 1,
    });
  });

  it('switches a last-played rule between days, a date and no value', async () => {
    const { user } = setup('advanced');
    await user.selectOptions(field(1), 'lastPlayed');
    const how = screen.getByRole('combobox', { name: 'Rule 1: how' });
    expect(how).toHaveValue('notInLastDays');
    expect(screen.getByRole('spinbutton', { name: 'Rule 1: days' })).toHaveValue(90);
    await user.selectOptions(how, 'before');
    expect(screen.getByLabelText('Rule 1: date')).toHaveValue('2026-12-12');
    await user.selectOptions(how, 'never');
    expect(screen.queryByLabelText('Rule 1: date')).not.toBeInTheDocument();
    expect(status()).toHaveTextContent('3 songs');
    await user.selectOptions(how, 'inLastDays');
    expect(screen.getByRole('spinbutton', { name: 'Rule 1: days' })).toHaveValue(90);
  });

  it('a number box can be cleared and retyped', async () => {
    const { user } = setup('simple');
    await user.selectOptions(field(1), 'added');
    const days = screen.getByRole('spinbutton', { name: 'Rule 1: days' });
    expect(days).toHaveValue(30);
    await user.clear(days);
    await user.type(days, '365');
    expect(days).toHaveValue(365);
    // The fake songs carry no date added, so none were added in the last year.
    expect(status()).toHaveTextContent('0 songs');
    await user.clear(days);
    await user.tab();
    expect(days).toHaveValue(365);
  });

  it('simple mode shows "any" for a playlist saved with it, instead of claiming every rule', () => {
    setup('simple', { ...emptySmartDefinition('Either'), match: 'any' });
    expect(screen.getByRole('radio', { name: 'Any rule' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByText('Songs that match every rule')).not.toBeInTheDocument();
  });

  it('offers the rating rule only when the library has ratings', () => {
    setup('advanced', emptySmartDefinition(), true);
    expect(within(field(1)).getByRole('option', { name: 'Rating' })).toBeInTheDocument();
  });

  it('edits a saved definition and turns the limit off again', async () => {
    const { user, onSave } = setup('advanced', {
      name: 'Old',
      match: 'all',
      rules: [{ field: 'artist', op: 'contains', value: 'kevin' }],
      sort: 'title',
      limit: { by: 'minutes', value: 30 },
      seed: 3,
    });
    expect(screen.getByRole('combobox', { name: 'Rule 1: how' })).toHaveValue('contains');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Rule 1: how' }), 'notContains');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Limit by' }), 'none');
    expect(screen.queryByRole('spinbutton', { name: 'How many' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({
      name: 'Old',
      match: 'all',
      rules: [{ field: 'artist', op: 'notContains', value: 'kevin' }],
      sort: 'title',
      seed: 3,
    });
  });

  it('Cancel leaves without saving', async () => {
    const { user, onSave, onCancel } = setup('simple');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('fits in Gujarati', async () => {
    setLanguage('gu');
    signInFake();
    renderWithI18n(
      <SmartPlaylistEditor
        title="x"
        initial={emptySmartDefinition()}
        mode="simple"
        genres={[]}
        onSave={() => undefined}
        onCancel={() => undefined}
        now={now}
      />,
    );
    expect(await screen.findByRole('button', { name: 'ક્યારેય ન વગાડેલાં' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'નિયમ ઉમેરો' })).toBeInTheDocument();
    setLanguage('en');
  });
});
