import { HubClientError } from '@renaissance/core';
import type { AboutAnswer, AboutClient } from '@renaissance/core/about';
import type { AskResponse } from '@renaissance/core/ask';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { aboutClientSource } from '../lib/about';
import { askClientSource } from '../lib/ask';
import { setHubForTests } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { signInFake } from '../test/fakes';
import { answer as catalogueAnswer, useFakeHub } from '../test/hub';
import { renderWithI18n } from '../test/render';
import { AboutPanel } from './AboutPanel';
import { AboutSection } from './AboutSection';
import { AskBar } from './AskBar';

const realAbout = aboutClientSource.make;
const realAsk = askClientSource.make;
afterEach(() => {
  aboutClientSource.make = realAbout;
  askClientSource.make = realAsk;
  setHubForTests(null);
});

const RG = 'mb:release-group:8e8a594f-2175-38c7-a871-abb68ec363e7';

const facts: AboutAnswer = {
  kind: 'album',
  id: 'jf-kob',
  facts: {
    title: 'Kind of Blue',
    artist: 'Miles Davis',
    year: 1959,
    type: 'Album',
    labels: ['Columbia'],
    genres: ['jazz', 'modal jazz'],
    tracks: 5,
    format: '12" Vinyl',
    editions: 128,
    description: '1959 studio album by Miles Davis',
  },
  excerpt: {
    text: 'Kind of Blue is a studio album by the American jazz musician Miles Davis.',
    language: 'en',
    source: 'wikipedia',
  },
  reason: 'no_key',
  sources: [
    { id: 'musicbrainz', title: 'Kind of Blue', url: 'https://musicbrainz.org/release-group/x' },
    {
      id: 'wikipedia',
      title: 'Kind of Blue',
      url: 'https://en.wikipedia.org/wiki/Kind_of_Blue',
      language: 'en',
    },
  ],
  fetchedAt: '2026-12-12T00:00:00.000Z',
};

const { reason: _offline, ...withoutReason } = facts;
const summarised: AboutAnswer = {
  ...withoutReason,
  summary: {
    sentences: [
      { text: 'Kind of Blue is an album by Miles Davis.', sources: ['musicbrainz'] },
      { text: 'It came out in 1959.', sources: ['musicbrainz', 'wikipedia'] },
      { text: 'Columbia released it.', sources: ['wikipedia'] },
    ],
    language: 'en',
    model: 'recorded',
    hash: '0123456789abcdef',
  },
};

function fakeAbout(
  get: (kind: string, id: string, language: string) => Promise<AboutAnswer>,
  report: () => Promise<AboutAnswer> = async () => ({ ...facts, reason: 'reported' }),
) {
  const client = {
    get: vi.fn(get),
    report: vi.fn(report),
  } as unknown as AboutClient;
  aboutClientSource.make = () => client;
  return client;
}

describe('AboutPanel (F81)', () => {
  it('with no summary shows the facts, the Wikipedia intro, why, and the sources as links', async () => {
    setLanguage('en');
    const client = fakeAbout(async () => facts);
    renderWithI18n(<AboutPanel kind="album" id="jf-kob" name="Kind of Blue" />);
    const region = await screen.findByRole('region', { name: 'About Kind of Blue' });
    expect(await within(region).findByText('1959 studio album by Miles Davis')).toBeInTheDocument();
    expect(within(region).getByText('Columbia')).toBeInTheDocument();
    expect(within(region).getByText('jazz, modal jazz')).toBeInTheDocument();
    expect(
      within(region).getByText('5 tracks · 12" Vinyl · 128 editions listed'),
    ).toBeInTheDocument();
    expect(within(region).getByText('From Wikipedia (English)')).toBeInTheDocument();
    expect(within(region).getByText(/^Kind of Blue is a studio album/)).toBeInTheDocument();
    expect(
      within(region).getByText(
        'The assistant is off on this hub, so here are the facts and the Wikipedia intro',
      ),
    ).toBeInTheDocument();
    const wiki = within(region).getByRole('link', { name: /^Wikipedia: Kind of Blue/ });
    expect(wiki).toHaveAttribute('href', 'https://en.wikipedia.org/wiki/Kind_of_Blue');
    expect(wiki).toHaveAttribute('rel', 'noopener noreferrer');
    expect(within(region).queryByRole('button', { name: 'Report a mistake' })).toBeNull();
    expect(client.get).toHaveBeenCalledWith('album', 'jf-kob', 'en', expect.any(AbortSignal));
  });

  it('shows the summary with each sentence naming its sources', async () => {
    setLanguage('en');
    fakeAbout(async () => summarised);
    renderWithI18n(<AboutPanel kind="album" id="jf-kob" name="Kind of Blue" />);
    const region = await screen.findByRole('region', { name: 'About Kind of Blue' });
    expect(await within(region).findByText('Summary')).toBeInTheDocument();
    expect(within(region).getByText(/Columbia released it\./)).toBeInTheDocument();
    // Four citations in three sentences, each a link to its source.
    expect(within(region).getAllByRole('link', { name: /^Source: / })).toHaveLength(4);
    // The excerpt gives way to the summary.
    expect(within(region).queryByText('From Wikipedia (English)')).toBeNull();
  });

  it('"Report a mistake" hides the summary and shows what the hub found again', async () => {
    setLanguage('en');
    const client = fakeAbout(
      async () => summarised,
      async () => ({ ...facts, reason: 'reported' }),
    );
    renderWithI18n(<AboutPanel kind="album" id="jf-kob" name="Kind of Blue" />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Report a mistake' }));
    expect(
      await screen.findByText("Thanks. That summary is hidden and won't be shown again"),
    ).toBeInTheDocument();
    expect(client.report).toHaveBeenCalledWith('album', 'jf-kob', 'en', '0123456789abcdef');
    expect(screen.queryByText('Summary')).toBeNull();
    expect(
      screen.getByText("A summary was reported as wrong, so it isn't shown"),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Report a mistake' })).toBeNull();
  });

  it('says when the report did not go through, and keeps the summary', async () => {
    setLanguage('en');
    fakeAbout(
      async () => summarised,
      async () => {
        throw new HubClientError(503, 'busy');
      },
    );
    renderWithI18n(<AboutPanel kind="album" id="jf-kob" name="Kind of Blue" />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Report a mistake' }));
    expect(await screen.findByText("Couldn't send the report. Try again")).toBeInTheDocument();
    expect(screen.getByText('Summary')).toBeInTheDocument();
  });

  it('offers to try again when MusicBrainz did not answer', async () => {
    setLanguage('en');
    let calls = 0;
    fakeAbout(async () => {
      calls += 1;
      if (calls === 1) throw new HubClientError(503, 'busy');
      return facts;
    });
    renderWithI18n(<AboutPanel kind="album" id="jf-kob" name="Kind of Blue" />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Columbia')).toBeInTheDocument();
  });

  it('says when there were too many lookups, and retries with a hub that arrived late', async () => {
    setLanguage('en');
    aboutClientSource.make = () => null;
    renderWithI18n(<AboutPanel kind="album" id="jf-kob" name="Kind of Blue" />);
    expect(
      await screen.findByText("Couldn't reach MusicBrainz. Try again in a minute"),
    ).toBeInTheDocument();
    let calls = 0;
    fakeAbout(async () => {
      calls += 1;
      if (calls === 1) throw new HubClientError(429, 'rate_limited');
      return facts;
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(
      await screen.findByText('Too many lookups this minute. Try again in a minute'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Columbia')).toBeInTheDocument();
  });

  it('reads Gujarati, with the page language named', async () => {
    setLanguage('gu');
    const client = fakeAbout(async () => ({
      ...facts,
      excerpt: { text: 'એ. આર. રહેમાન ભારતીય સંગીતકાર છે.', language: 'gu', source: 'wikipedia' },
    }));
    renderWithI18n(<AboutPanel kind="artist" id="jf-r" name="A. R. Rahman" />);
    expect(await screen.findByText('Wikipedia માંથી (ગુજરાતી)')).toBeInTheDocument();
    expect(client.get).toHaveBeenCalledWith('artist', 'jf-r', 'gu', expect.any(AbortSignal));
    setLanguage('en');
  });
});

describe('AboutSection', () => {
  it('asks the hub only when opened', async () => {
    setLanguage('en');
    const client = fakeAbout(async () => facts);
    renderWithI18n(
      <AboutSection kind="album" id="jf-kob" name="Kind of Blue" label="About this album" />,
    );
    const toggle = screen.getByRole('button', { name: 'About this album' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(client.get).not.toHaveBeenCalled();
    await userEvent.setup().click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByText('Columbia')).toBeInTheDocument();
    expect(client.get).toHaveBeenCalledTimes(1);
  });
});

describe('the Ask bar explain card (F81)', () => {
  it('shows the same About note for an album the answer explains', async () => {
    setLanguage('en');
    signInFake();
    useFakeHub({ search: (q) => catalogueAnswer(q) });
    const answer: AskResponse = {
      model: 'recorded',
      language: 'en',
      instant: { tracks: [], albums: [], artists: [] },
      actions: [
        {
          tool: 'explain',
          input: { subjectId: RG },
          ranBy: 'hub',
          undoable: false,
          summary: 'About Kind of Blue',
          result: {
            subject: { title: 'Kind of Blue', artist: 'Miles Davis' },
            source: 'https://musicbrainz.org/release-group/8e8a594f-2175-38c7-a871-abb68ec363e7',
            about: { kind: 'album', id: RG },
          },
        },
      ],
      why: 'Here is what the sources say.',
      rejected: [],
      tools: [],
    };
    askClientSource.make = () =>
      ({ ask: vi.fn(async () => answer), undo: vi.fn(), budget: vi.fn() }) as never;
    const client = fakeAbout(async () => summarised);
    renderWithI18n(<AskBar />);
    const user = userEvent.setup();
    await user.type(screen.getByRole('combobox'), 'tell me about kind of blue');
    await user.click(
      await screen.findByRole('option', { name: 'Ask: tell me about kind of blue' }),
    );
    const note = await screen.findByRole('region', { name: 'About Kind of Blue' });
    expect(await within(note).findByText(/Columbia released it\./)).toBeInTheDocument();
    expect(within(note).getByRole('button', { name: 'Report a mistake' })).toBeInTheDocument();
    expect(client.get).toHaveBeenCalledWith('album', RG, 'en', expect.any(AbortSignal));
  });
});
