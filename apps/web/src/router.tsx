import { createBrowserRouter } from 'react-router';
import type { RouteObject } from 'react-router';

import { withStrings } from './lib/i18n';
import { lazyRoute } from './lib/lazy';
import { Home } from './routes/Home';
import { NotFound } from './routes/NotFound';
import { Root } from './routes/Root';

/**
 * Home and the shell load with the page; every other screen is its own chunk so the first load stays
 * under the budget (vite.config.ts, scripts/check-bundle-size.mjs), and arrives with its strings: the
 * namespaces listed with it (`withStrings`), fetched beside the chunk. A chunk that fails to load
 * offline raises `OfflineError`, which the error page names and retries when the connection returns.
 */
export const routes: RouteObject[] = [
  {
    path: '/',
    Component: Root,
    ErrorBoundary: NotFound,
    HydrateFallback: () => null,
    children: [
      { index: true, Component: Home },
      {
        path: 'library',
        lazy: lazyRoute(
          withStrings(() => import('./routes/Library'), ['library', 'tracks', 'smart']),
          (m) => m.Library,
        ),
      },
      {
        path: 'album/:id',
        lazy: lazyRoute(
          withStrings(() => import('./routes/Album'), ['album', 'tracks']),
          (m) => m.AlbumPage,
        ),
      },
      {
        path: 'artist/:id',
        lazy: lazyRoute(
          withStrings(() => import('./routes/Artist'), ['artist', 'library', 'tracks']),
          (m) => m.ArtistPage,
        ),
      },
      {
        path: 'playlist/:id',
        lazy: lazyRoute(
          withStrings(() => import('./routes/Playlist'), ['playlist', 'tracks', 'queue']),
          (m) => m.PlaylistPage,
        ),
      },
      {
        path: 'smart/new',
        lazy: lazyRoute(
          withStrings(() => import('./routes/SmartPlaylistEdit'), ['smart', 'library']),
          (m) => m.SmartPlaylistEdit,
        ),
      },
      {
        path: 'smart/:id/edit',
        lazy: lazyRoute(
          withStrings(() => import('./routes/SmartPlaylistEdit'), ['smart', 'library']),
          (m) => m.SmartPlaylistEdit,
        ),
      },
      {
        path: 'smart/:id',
        lazy: lazyRoute(
          withStrings(
            () => import('./routes/SmartPlaylist'),
            ['smart', 'playlist', 'album', 'library', 'tracks', 'queue'],
          ),
          (m) => m.SmartPlaylistPage,
        ),
      },
      {
        path: 'favorites',
        lazy: lazyRoute(
          withStrings(() => import('./routes/Favorites'), ['favorites', 'library', 'tracks']),
          (m) => m.Favorites,
        ),
      },
      {
        path: 'search',
        lazy: lazyRoute(
          withStrings(() => import('./routes/Search'), ['search', 'library', 'tracks']),
          (m) => m.Search,
        ),
      },
      {
        path: 'queue',
        lazy: lazyRoute(
          withStrings(() => import('./routes/Queue'), ['queue', 'tracks']),
          (m) => m.Queue,
        ),
      },
      {
        path: 'now-playing',
        lazy: lazyRoute(
          withStrings(() => import('./routes/NowPlaying'), ['nowPlaying', 'tracks']),
          (m) => m.NowPlaying,
        ),
      },
      {
        path: 'settings',
        lazy: lazyRoute(
          withStrings(() => import('./routes/Settings'), ['settings']),
          (m) => m.Settings,
        ),
      },
      {
        path: 'discover',
        lazy: lazyRoute(
          withStrings(() => import('./routes/Discover'), ['discover', 'search']),
          (m) => m.Discover,
        ),
      },
      {
        path: 'requests',
        lazy: lazyRoute(
          withStrings(() => import('./routes/Requests'), ['requests']),
          (m) => m.Requests,
        ),
      },
      {
        path: 'sign-in',
        lazy: lazyRoute(
          withStrings(() => import('./routes/SignIn'), ['signIn']),
          (m) => m.SignIn,
        ),
      },
    ],
  },
];

export const router = createBrowserRouter(routes);
