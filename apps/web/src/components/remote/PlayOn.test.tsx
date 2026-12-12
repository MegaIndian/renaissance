import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setLanguage } from '../../lib/i18n';
import { resetRemoteForTests, remoteControl, transportFor } from '../../lib/remote';
import { remoteModeStore } from '../../lib/remote-mode';
import { toastStore } from '../../lib/toast';
import { settingsStore } from '../../lib/settings';
import { fakeSessionsServer } from '../../test/fake-sessions';
import { session, signInFake, tracks } from '../../test/fakes';
import { renderWithI18n } from '../../test/render';
import { setViewport } from '../../test/setup';
import { NowPlayingBar } from '../NowPlayingBar';

const items = tracks.map((t) => ({
  Id: t.id,
  Name: t.title,
  Artists: [t.artistName],
  RunTimeTicks: t.duration * 10_000_000,
}));

function setup(mode: 'simple' | 'advanced' = 'advanced') {
  setLanguage('en');
  setViewport(1280);
  settingsStore.set((s) => ({ ...s, mode }));
  const signed = signInFake();
  Object.assign(signed.adapter, { authorizationHeader: () => 'MediaBrowser Token="t"' });
  const server = fakeSessionsServer(items, session.userId);
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const { status, json } = server.handle(init?.method ?? 'GET', url, body);
    return new Response(json === undefined ? null : JSON.stringify(json), { status });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { ...signed, server, fetchMock };
}

describe('Play on another Jellyfin app (F57)', () => {
  beforeEach(() => {
    resetRemoteForTests();
  });
  afterEach(() => {
    resetRemoteForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    settingsStore.set((s) => ({ ...s, mode: 'simple' }));
  });

  it('lists the controllable sessions by device name and sends the queue to the one picked', async () => {
    const { player, server } = setup();
    player.playTracks(tracks.slice(0, 3), 1);
    player.seek(42);
    renderWithI18n(<NowPlayingBar />);
    const user = userEvent.setup();
    const button = await screen.findByRole('button', { name: 'Play on another device' });
    await waitFor(() => expect(remoteControl()?.state.listed).toBe(true));
    await user.click(button);
    const menu = screen.getByRole('menu', { name: 'Play on another device' });
    // The Kodi box does not take remote control: it is left out.
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((i) => i.textContent),
    ).toEqual(['Living room TVJellyfin Android TV']);
    await user.click(within(menu).getByRole('menuitem', { name: /Living room TV/ }));

    const bar = await screen.findByRole('contentinfo', { name: 'Playing on Living room TV' });
    const play = server.calls.find((c) => c.path === '/Sessions/s-tv/Playing');
    expect(play?.query).toMatchObject({
      PlayCommand: 'PlayNow',
      ItemIds: tracks
        .slice(0, 3)
        .map((t) => t.id)
        .join(','),
      StartIndex: '1',
      StartPositionTicks: String(42 * 10_000_000),
    });
    expect(player.snapshot.status).toBe('paused');
    expect(within(bar).getByText(tracks[1]!.title)).toBeInTheDocument();
    expect(toastStore.get()?.message).toBe('Playing on Living room TV');
  });

  it('controls the other app: pause, next, seek, volume, and shows what it reports', async () => {
    const { player, server } = setup();
    player.playTracks(tracks.slice(0, 3), 0);
    renderWithI18n(<NowPlayingBar />);
    await waitFor(() => expect(remoteControl()?.state.listed).toBe(true));
    const tv = remoteControl()!.state.sessions[0]!;
    const { playOn } = await import('../../lib/remote');
    await act(() => playOn(tv));
    const bar = await screen.findByRole('contentinfo', { name: 'Playing on Living room TV' });
    const user = userEvent.setup();

    await user.click(within(bar).getByRole('button', { name: 'Pause' }));
    expect(server.calls.at(-1)?.path).toBe('/Sessions/s-tv/Playing/Pause');
    expect(within(bar).getByRole('button', { name: 'Play' })).toBeInTheDocument();

    await user.click(within(bar).getByRole('button', { name: 'Next' }));
    expect(server.calls.at(-1)?.path).toBe('/Sessions/s-tv/Playing/NextTrack');
    await act(() => remoteControl()!.refresh());
    expect(within(bar).getByText(tracks[1]!.title)).toBeInTheDocument();

    await user.click(within(bar).getByRole('button', { name: 'Previous' }));
    expect(server.calls.at(-1)?.path).toBe('/Sessions/s-tv/Playing/PreviousTrack');

    const seek = within(bar).getByRole('slider', { name: 'Position' });
    // A drag sends once, when the slider rests.
    const sent = server.calls.length;
    for (const value of ['40', '70', '100']) fireEvent.change(seek, { target: { value } });
    expect(seek).toHaveValue('100');
    await waitFor(() => expect(server.calls.at(-1)?.path).toBe('/Sessions/s-tv/Playing/Seek'));
    expect(server.calls.slice(sent).filter((c) => c.path.endsWith('/Seek'))).toHaveLength(1);
    expect(server.calls.at(-1)?.query).toEqual({ SeekPositionTicks: String(100 * 10_000_000) });

    const volume = within(bar).getByRole('slider', { name: 'Volume' });
    expect(volume).toHaveValue('60');
    fireEvent.change(volume, { target: { value: '0' } });
    await waitFor(() => expect(server.calls.at(-1)?.path).toBe('/Sessions/s-tv/Command'));
    expect(server.calls.at(-1)).toMatchObject({
      path: '/Sessions/s-tv/Command',
      body: { Name: 'SetVolume', Arguments: { Volume: '0' } },
    });
    expect(player.snapshot.status).toBe('paused');
  });

  it('Play here pauses the other app and picks up here at its song and position', async () => {
    const { player, server } = setup();
    player.playTracks(tracks.slice(0, 3), 0);
    renderWithI18n(<NowPlayingBar />);
    await waitFor(() => expect(remoteControl()?.state.listed).toBe(true));
    const { playOn } = await import('../../lib/remote');
    await act(() => playOn(remoteControl()!.state.sessions[0]!));
    await act(async () => {
      await remoteControl()!.send({ type: 'next' });
      server.advance(25);
      await remoteControl()!.refresh();
    });
    const bar = await screen.findByRole('contentinfo', { name: 'Playing on Living room TV' });
    await userEvent.setup().click(within(bar).getByRole('button', { name: 'Play here' }));
    await waitFor(() => expect(remoteModeStore.get()).toBe(false));
    expect(server.calls.at(-1)?.path).toBe('/Sessions/s-tv/Playing/Pause');
    expect(player.snapshot.queue.index).toBe(1);
    expect(Math.round(player.snapshot.position)).toBe(25);
    expect(player.snapshot.status === 'playing' || player.snapshot.status === 'loading').toBe(true);
    await waitFor(() => expect(toastStore.get()?.message).toBe('Playing here'));
  });

  it('a song played here while the TV plays goes to the TV', async () => {
    const { player, server } = setup();
    player.playTracks(tracks.slice(0, 2), 0);
    renderWithI18n(<NowPlayingBar />);
    await waitFor(() => expect(remoteControl()?.state.listed).toBe(true));
    const { playOn } = await import('../../lib/remote');
    await act(() => playOn(remoteControl()!.state.sessions[0]!));
    await act(async () => {
      player.playTracks([tracks[2]!], 0);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(server.calls.at(-1)?.query).toMatchObject({ ItemIds: tracks[2]!.id }),
    );
    expect(player.snapshot.status).toBe('paused');
    // Sent once, even though the local player went through loading.
    const sends = server.calls.filter((c) => c.path === '/Sessions/s-tv/Playing');
    expect(sends).toHaveLength(2);
  });

  it('Play on the same song here resumes the TV instead of restarting it', async () => {
    const { player, server } = setup();
    player.playTracks(tracks.slice(0, 2), 0);
    player.seek(30);
    renderWithI18n(<NowPlayingBar />);
    await waitFor(() => expect(remoteControl()?.state.listed).toBe(true));
    const { playOn } = await import('../../lib/remote');
    await act(() => playOn(remoteControl()!.state.sessions[0]!));
    await act(() => remoteControl()!.send({ type: 'pause' }));
    const before = server.calls.length;
    await act(async () => {
      await player.play();
    });
    await waitFor(() =>
      expect(server.calls.slice(before).map((c) => c.path)).toEqual([
        '/Sessions/s-tv/Playing/Unpause',
      ]),
    );
    expect(player.snapshot.status).toBe('paused');
    expect(Math.round(player.snapshot.position)).toBe(30);
  });

  it('a song that cannot be sent to the TV says so', async () => {
    const { player, fetchMock } = setup();
    player.playTracks(tracks.slice(0, 2), 0);
    renderWithI18n(<NowPlayingBar />);
    await waitFor(() => expect(remoteControl()?.state.listed).toBe(true));
    const { playOn } = await import('../../lib/remote');
    await act(() => playOn(remoteControl()!.state.sessions[0]!));
    fetchMock.mockImplementation(async () => new Response(null, { status: 404 }));
    await act(async () => {
      player.playTracks([tracks[2]!], 0);
      await Promise.resolve();
    });
    await waitFor(() => expect(toastStore.get()?.message).toBe('Could not reach Living room TV'));
  });

  it('shows the volume only for an app that takes SetVolume', async () => {
    const { player, server } = setup();
    server.tv()['SupportedCommands'] = ['Mute'];
    player.playTracks(tracks.slice(0, 2), 0);
    renderWithI18n(<NowPlayingBar />);
    await waitFor(() => expect(remoteControl()?.state.listed).toBe(true));
    const { playOn } = await import('../../lib/remote');
    await act(() => playOn(remoteControl()!.state.sessions[0]!));
    const bar = await screen.findByRole('contentinfo', { name: 'Playing on Living room TV' });
    expect(within(bar).queryByRole('slider', { name: 'Volume' })).toBeNull();
  });

  it('closing leaves the other app playing; a lost app says so', async () => {
    const { player, server } = setup();
    player.playTracks(tracks.slice(0, 2), 0);
    renderWithI18n(<NowPlayingBar />);
    await waitFor(() => expect(remoteControl()?.state.listed).toBe(true));
    const { playOn } = await import('../../lib/remote');
    await act(() => playOn(remoteControl()!.state.sessions[0]!));
    const [removed] = server.sessions.splice(0, 1);
    await act(async () => {
      for (let i = 0; i < 3; i++) await remoteControl()!.refresh();
    });
    expect(await screen.findByText('Living room TV stopped answering')).toBeInTheDocument();
    const before = server.calls.length;
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'Stop controlling Living room TV' }));
    await waitFor(() => expect(remoteModeStore.get()).toBe(false));
    expect(server.calls.slice(before).some((c) => c.method === 'POST')).toBe(false);
    expect(player.snapshot.status).toBe('paused');
    // Undo takes control again, without sending the TV anything.
    server.sessions.unshift(removed!);
    await act(() => remoteControl()!.refresh());
    expect(toastStore.get()?.message).toBe('Stopped controlling Living room TV');
    act(() => toastStore.get()?.undo?.());
    expect(remoteModeStore.get()).toBe(true);
    expect(server.calls.slice(before).some((c) => c.method === 'POST')).toBe(false);
  });

  it('a TV that cannot be reached says so and keeps playing here', async () => {
    const { player, fetchMock } = setup();
    player.playTracks(tracks.slice(0, 2), 0);
    renderWithI18n(<NowPlayingBar />);
    await waitFor(() => expect(remoteControl()?.state.listed).toBe(true));
    fetchMock.mockImplementation(async () => new Response(null, { status: 500 }));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Play on another device' }));
    await user.click(screen.getByRole('menuitem', { name: /Living room TV/ }));
    await waitFor(() => expect(toastStore.get()?.message).toBe('Could not reach Living room TV'));
    expect(remoteModeStore.get()).toBe(false);
  });

  it('simple mode shows the button only while there is an app to pick', async () => {
    const { player, server } = setup('simple');
    server.sessions.splice(0, 1);
    player.playTracks(tracks.slice(0, 2), 0);
    renderWithI18n(<NowPlayingBar />);
    await waitFor(() => expect(remoteControl()?.state.listed).toBe(true));
    expect(screen.queryByRole('button', { name: 'Play on another device' })).toBeNull();
    settingsStore.set((s) => ({ ...s, mode: 'advanced' }));
    await user().click(await screen.findByRole('button', { name: 'Play on another device' }));
    expect(
      screen.getByRole('menuitem', { name: 'No Jellyfin apps to control right now' }),
    ).toBeDisabled();
  });
});

function user() {
  return userEvent.setup();
}

describe('transportFor', () => {
  it('calls the server with the token, the query and a JSON body', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const adapter = {
      server: { url: 'http://jf.test/base' },
      authorizationHeader: (token: string) => `MediaBrowser Token="${token}"`,
    } as never;
    const send = transportFor(adapter, session, (input, init) => {
      seen.push({ url: String(input), init });
      return Promise.resolve(new Response(seen.length === 1 ? '[1]' : null, { status: 200 }));
    });
    expect(await send({ method: 'GET', path: '/Sessions', params: { a: 'b c' } })).toEqual([1]);
    let expired = 0;
    const revoked = transportFor(
      adapter,
      session,
      () => Promise.resolve(new Response(null, { status: 401 })),
      () => expired++,
    );
    await expect(revoked({ method: 'GET', path: '/Sessions' })).rejects.toThrow('HTTP 401');
    expect(expired).toBe(1);
    expect(seen[0]?.url).toBe('http://jf.test/base/Sessions?a=b+c');
    expect((seen[0]?.init?.headers as Record<string, string>)['Authorization']).toBe(
      `MediaBrowser Token="${session.token}"`,
    );
    expect(await send({ method: 'POST', path: '/x', body: { Name: 'SetVolume' } })).toBeUndefined();
    expect(seen[1]?.init?.body).toBe('{"Name":"SetVolume"}');
    await expect(
      transportFor(adapter, session, () => Promise.resolve(new Response(null, { status: 404 })))({
        method: 'GET',
        path: '/y',
      }),
    ).rejects.toThrow('HTTP 404');
  });
});
