import { greetingKey, sortItems } from '@renaissance/core';
import type { Track } from '@renaissance/core';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, Text, View } from 'react-native';

import { Button, LinkButton } from '@/components/Button';
import { AlbumCard, TrackCard } from '@/components/Cards';
import { EmptyState } from '@/components/EmptyState';
import { Icon } from '@/components/Icon';
import { Row, RowItem } from '@/components/Row';
import { SyncStatus } from '@/components/SyncStatus';
import { playNow } from '@/lib/actions';
import { useLibrary, useRecentlyPlayed, useSession } from '@/lib/queries';
import { useMode } from '@/lib/settings';
import { useTheme } from '@/lib/theme';

/**
 * Home (F7, F84), mirroring web: greeting and three rows (My songs, Recently played, Made for you)
 * in big type; advanced adds Recently added and Most played and names the phase mixes arrive in. Signed out, one EmptyState carries the only primary action: Sign in.
 */
export default function Home() {
  const { t } = useTranslation();
  const { colors, radius, type, space, scale } = useTheme();
  const session = useSession();
  const { snapshot, ready } = useLibrary();
  const recent = useRecentlyPlayed(12);
  const mode = useMode();
  const recentlyAdded = useMemo(
    () =>
      snapshot.albums.length
        ? { albums: sortItems(snapshot.albums, 'dateAdded').slice(0, 12), tracks: [] as Track[] }
        : { albums: [], tracks: sortItems(snapshot.tracks, 'dateAdded').slice(0, 12) },
    [snapshot.albums, snapshot.tracks],
  );
  const mostPlayed = useMemo(
    () =>
      sortItems(
        snapshot.tracks.filter((x) => x.playCount > 0),
        'playCount',
      ).slice(0, 12),
    [snapshot.tracks],
  );
  const favorites = useMemo(
    () =>
      sortItems(
        snapshot.tracks.filter((x) => x.isFavorite),
        'lastPlayed',
      ).slice(0, 12),
    [snapshot.tracks],
  );
  const signedIn = session.status === 'signedIn' ? session.session : null;
  const greeting = signedIn
    ? t('home.greetingWithName', { greeting: t(greetingKey()), name: signedIn.userName })
    : t(greetingKey());
  const heading = (
    <Text
      accessibilityRole="header"
      style={{ color: colors.foreground, fontSize: type.display.size * scale, fontWeight: '600' }}
    >
      {greeting}
    </Text>
  );

  if (!signedIn) {
    const rows = [
      { title: t('home.mySongs'), empty: t('home.mySongsEmpty') },
      { title: t('home.recent'), empty: t('home.recentEmpty') },
      { title: t('home.mixes'), empty: t('home.mixesEmpty') },
    ];
    return (
      <ScrollView
        contentContainerStyle={{ padding: space[4], gap: space[6] }}
        style={{ backgroundColor: colors.background }}
      >
        {heading}
        {session.status === 'signedOut' ? (
          <EmptyState
            title={t('home.empty')}
            description={t('home.emptyBody')}
            art={
              <View
                accessibilityElementsHidden
                style={{
                  width: space[12],
                  height: space[12],
                  borderRadius: radius.pill,
                  backgroundColor: colors.muted,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Icon name="person" size={space[6]} />
              </View>
            }
            action={<LinkButton href="/sign-in" tone="primary" title={t('signIn.submit')} />}
          />
        ) : null}
        {rows.map((row) =>
          session.status === 'loading' ? (
            <Row key={row.title} title={row.title} empty={row.empty} count={0} pending>
              {null}
            </Row>
          ) : (
            <View key={row.title} style={{ gap: space[2] }}>
              <Text
                accessibilityRole="header"
                style={{
                  color: colors.foreground,
                  fontSize: type.heading.size * scale,
                  fontWeight: '600',
                }}
              >
                {row.title}
              </Text>
              <EmptyState title={row.empty} quiet />
            </View>
          ),
        )}
        <Text style={{ color: colors.mutedForeground, fontSize: type.caption.size * scale }}>
          {t('status.preAlpha')}
        </Text>
      </ScrollView>
    );
  }

  const trackRow = (tracks: Track[]) =>
    tracks.map((track, i) => (
      <RowItem key={track.id}>
        <TrackCard track={track} onPlay={() => playNow(tracks, i)} />
      </RowItem>
    ));

  return (
    <ScrollView
      contentContainerStyle={{ padding: space[4], gap: space[6] }}
      style={{ backgroundColor: colors.background }}
    >
      <View style={{ gap: space[1] }}>
        {heading}
        <SyncStatus />
      </View>
      <Row
        title={t('home.mySongs')}
        empty={t('home.mySongsEmpty')}
        emptyBody={t('home.mySongsEmptyBody')}
        count={favorites.length}
        pending={!ready}
      >
        {trackRow(favorites)}
      </Row>
      <Row
        title={t('home.recent')}
        empty={t('home.recentEmpty')}
        count={recent.length}
        pending={!ready}
      >
        {trackRow(recent)}
      </Row>
      {mode === 'advanced' ? (
        <>
          <Row
            title={t('home.recentlyAdded')}
            empty={t('home.recentlyAddedEmpty')}
            count={recentlyAdded.albums.length + recentlyAdded.tracks.length}
            pending={!ready}
          >
            {recentlyAdded.albums.map((album) => (
              <RowItem key={album.id}>
                <AlbumCard album={album} />
              </RowItem>
            ))}
            {trackRow(recentlyAdded.tracks)}
          </Row>
          <Row
            title={t('home.mostPlayed')}
            empty={t('home.mostPlayedEmpty')}
            count={mostPlayed.length}
            pending={!ready}
          >
            {trackRow(mostPlayed)}
          </Row>
        </>
      ) : null}
      <View style={{ gap: space[2] }}>
        <Text
          accessibilityRole="header"
          style={{
            color: colors.foreground,
            fontSize: type.heading.size * scale,
            fontWeight: '600',
          }}
        >
          {t('home.mixes')}
        </Text>
        <EmptyState
          title={t('home.mixesEmpty')}
          {...(mode === 'advanced' ? { description: t('home.mixesPhase') } : {})}
          quiet={mode !== 'advanced'}
        />
      </View>
      {snapshot.tracks.length ? (
        <Button
          tone="secondary"
          title={t('home.shuffleAll')}
          icon={<Icon name="shuffle" />}
          onPress={() => playNow(sortItems(snapshot.tracks, 'random', 'asc', Date.now()))}
        />
      ) : null}
    </ScrollView>
  );
}
