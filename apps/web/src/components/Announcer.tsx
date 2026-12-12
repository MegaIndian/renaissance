import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { announce, announcementStore } from '../lib/announce';
import { titleOf } from '../lib/names';
import { getPlayer } from '../lib/player';
import { runShortcut, shortcutFor } from '../lib/shortcuts';
import { useCurrentTrack, usePlayer } from '../lib/usePlayer';
import { useStoreValue } from '../lib/useStore';

/**
 * The shell's polite live region (F68), off screen: it says the name of each song as it starts
 * playing (a queue restored on load stays quiet until it plays) and what a volume shortcut did. It also listens for the player
 * shortcuts (`lib/shortcuts.ts`) on the whole page.
 */
export function Announcer() {
  const { t } = useTranslation();
  const announcement = useStoreValue(announcementStore);
  const track = useCurrentTrack();
  const { status } = usePlayer();
  const moving = status === 'playing' || status === 'loading';
  const said = useRef<string | undefined>(undefined);

  // Each song is said once, when it starts moving: a queue restored on load is quiet until played,
  // and pausing and playing the same song again says nothing new.
  useEffect(() => {
    if (!track || !moving || said.current === track.id) return;
    said.current = track.id;
    announce(
      track.artistName
        ? t('player.startedAnnounce', { title: titleOf(track, t), artist: track.artistName })
        : t('player.startedAnnounceNoArtist', { title: titleOf(track, t) }),
    );
  }, [track, moving, t]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const action = shortcutFor(event);
      if (!action) return;
      const result = runShortcut(action, getPlayer());
      if (result === false) return;
      event.preventDefault();
      if (!result) return;
      announce(
        'muted' in result
          ? t('player.muted')
          : t('player.volumeAt', { percent: Math.round(result.volume * 100) }),
      );
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [t]);

  return (
    <div aria-live="polite" aria-atomic="true" className="sr-only">
      {announcement ? <span key={announcement.id}>{announcement.message}</span> : null}
    </div>
  );
}
