import {
  emptySmartDefinition,
  smartPreset,
  smartPresetKeys,
} from '@renaissance/core/smart-playlists';
import type { SmartDefinition, SmartPresetKey } from '@renaissance/core/smart-playlists';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router';

import { useMode } from '../lib/mode';
import { useLibrary, useSession } from '../lib/queries';
import { saveSmartPlaylist, useSmartPlaylists } from '../lib/smart-playlists';
import { usePageTitle } from '../lib/title';
import { EmptyState } from '../components/EmptyState';
import { SignedOut } from '../components/SignedOut';
import { SmartPlaylistEditor } from '../components/SmartPlaylistEditor';

function isPreset(value: string | null): value is SmartPresetKey {
  return !!value && (smartPresetKeys as readonly string[]).includes(value);
}

/**
 * New smart playlist (`/smart/new`, `?preset=` to start from one) and editing one
 * (`/smart/:id/edit`). Saving goes to the playlist; Cancel goes back.
 */
export function SmartPlaylistEdit() {
  const { t } = useTranslation();
  const { id } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const mode = useMode();
  const session = useSession();
  const { snapshot, ready } = useLibrary();
  const playlists = useSmartPlaylists();
  const existing = id ? playlists.find((p) => p.id === id) : undefined;
  const preset = params.get('preset');
  const title = existing ? t('smart.editTitle') : t('smart.newTitle');
  usePageTitle(title);

  // The editor takes this once, when it mounts (keyed by the playlist), so a later change to the
  // saved list does not reset what is being typed.
  const initial = ((): SmartDefinition => {
    if (existing) {
      const { id: _id, createdAt: _c, updatedAt: _u, ...definition } = existing;
      return definition;
    }
    if (isPreset(preset)) return { ...smartPreset(preset), name: t(`smart.preset.${preset}`) };
    return emptySmartDefinition();
  })();

  if (session.status === 'signedOut') return <SignedOut title={title} />;
  if (id && !existing) return ready ? <EmptyState title={t('smart.notFound')} quiet /> : null;

  return (
    <SmartPlaylistEditor
      key={existing?.id ?? 'new'}
      title={title}
      initial={initial}
      mode={mode}
      genres={snapshot.genres}
      onCancel={() => {
        // Back where the user came from; opened straight from an address, to the playlist or the list.
        if (location.key !== 'default') void navigate(-1);
        else if (existing) void navigate(`/smart/${encodeURIComponent(existing.id)}`);
        else void navigate('/library?section=playlists');
      }}
      onSave={(definition) => {
        const saved = saveSmartPlaylist(definition, t, existing?.id);
        if (saved) void navigate(`/smart/${encodeURIComponent(saved.id)}`, { replace: true });
      }}
    />
  );
}
