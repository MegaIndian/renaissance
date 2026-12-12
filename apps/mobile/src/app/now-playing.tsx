import { useRouter } from 'expo-router';
import type { PlayerSnapshot, Track } from '@renaissance/core';
import type { TFunction } from 'i18next';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, Text, View } from 'react-native';
import type { LayoutChangeEvent } from 'react-native';

import { Artwork } from '@/components/Artwork';
import { Button } from '@/components/Button';
import { EmptyState } from '@/components/EmptyState';
import { FavoriteButton } from '@/components/FavoriteButton';
import { Icon } from '@/components/Icon';
import { Scrubber, TransportControls } from '@/components/PlayerControls';
import { Toast } from '@/components/Toast';
import { titleOf } from '@/lib/names';
import { useSnapshot } from '@/lib/queries';
import { useMode } from '@/lib/settings';
import { useTheme } from '@/lib/theme';
import { useCurrentTrack, usePlayer } from '@/lib/usePlayer';

/**
 * Now playing (F24): art, title and artist, the heart, the scrubber, the transport with the one
 * blue on Play, and the way to the queue. Says when the song could not be played or the server is
 * transcoding it; advanced mode names direct or transcoded, codec and bitrate, as on web. The art
 * shrinks to the height left over, so a two-line title on a small phone keeps Queue on screen.
 */
export default function NowPlaying() {
  const { t } = useTranslation();
  const router = useRouter();
  const { colors, space, type, scale } = useTheme();
  const track = useCurrentTrack();
  const { status, error, method, quality } = usePlayer();
  const snapshot = useSnapshot();
  const mode = useMode();
  const [frame, setFrame] = useState({ width: 0, height: 0 });
  const [below, setBelow] = useState(0);
  const measure = (e: LayoutChangeEvent) =>
    setFrame({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height });
  if (!track) {
    return (
      <View style={{ flex: 1, padding: space[4], backgroundColor: colors.background }}>
        <EmptyState title={t('queue.empty')} description={t('queue.emptyBody')} />
      </View>
    );
  }
  const cached = snapshot.tracks.find((x) => x.id === track.id) ?? track;
  const line =
    status === 'error'
      ? error === 'signed-out'
        ? t('player.signedOut')
        : t('player.error')
      : status === 'loading'
        ? t('player.loading')
        : mode === 'advanced'
          ? streamDetails(track, method, quality, t)
          : method === 'transcode'
            ? t('player.transcode')
            : null;
  const pad = space[6];
  const largest = space[12] * 7;
  // Width of the screen, capped, and no taller than what the controls below leave.
  const side =
    frame.width && below
      ? Math.max(
          space[12] * 2,
          Math.min(frame.width - pad * 2, largest, frame.height - below - pad * 3),
        )
      : undefined;
  return (
    <View
      testID="now-playing-screen"
      style={{ flex: 1, backgroundColor: colors.background }}
      onLayout={measure}
    >
      <ScrollView contentContainerStyle={{ padding: pad, gap: pad }}>
        <View
          testID="now-playing-art"
          style={{ width: side ?? '100%', maxWidth: largest, alignSelf: 'center' }}
        >
          <Artwork item={{ id: track.albumId ?? track.id, imageId: track.imageId }} />
        </View>
        <View
          testID="now-playing-controls"
          style={{ gap: pad }}
          onLayout={(e: LayoutChangeEvent) => setBelow(e.nativeEvent.layout.height)}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3] }}>
            <View style={{ flex: 1, minWidth: 0, gap: space[1] }}>
              <Text
                testID="now-playing-title"
                accessibilityRole="header"
                numberOfLines={2}
                style={{
                  color: colors.foreground,
                  fontSize: type.display.size * scale,
                  fontWeight: '600',
                }}
              >
                {titleOf(track, t)}
              </Text>
              <Text
                numberOfLines={1}
                style={{ color: colors.mutedForeground, fontSize: type.body.size * scale }}
              >
                {[track.artistName || t('library.unknownArtist'), track.albumTitle]
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
            </View>
            <FavoriteButton kind="track" item={cached} />
          </View>
          <Scrubber />
          {line ? (
            <Text
              accessibilityLiveRegion="polite"
              style={{
                color: status === 'error' ? colors.danger : colors.mutedForeground,
                fontSize: type.caption.size * scale,
              }}
            >
              {line}
            </Text>
          ) : null}
          <TransportControls />
          <View style={{ alignItems: 'center' }}>
            <Button
              testID="open-queue"
              tone="secondary"
              title={t('player.queue')}
              icon={<Icon name="queue" />}
              onPress={() => router.push('/queue')}
            />
          </View>
        </View>
      </ScrollView>
      <Toast />
    </View>
  );
}

/**
 * Direct or transcoded, codec and bitrate (advanced mode, as web's PlaybackDetails). A transcoded
 * stream is MP3 at the cap the player asked for, or the source bitrate when the cap is above it.
 */
export function streamDetails(
  track: Track,
  method: PlayerSnapshot['method'],
  quality: PlayerSnapshot['quality'],
  t: TFunction,
): string | null {
  if (!method) return null;
  const transcoded = method === 'transcode';
  const cap = quality && quality !== 'original' ? quality.maxBitrate : undefined;
  const bitrate = transcoded
    ? cap && track.bitrate
      ? Math.min(cap, track.bitrate)
      : (cap ?? track.bitrate)
    : track.bitrate;
  return [
    transcoded ? t('player.transcode') : t('player.direct'),
    transcoded ? 'MP3' : track.codec?.toUpperCase(),
    bitrate ? `${Math.round(bitrate / 1000)} kbps` : undefined,
    track.sampleRate ? `${(track.sampleRate / 1000).toFixed(1)} kHz` : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}
