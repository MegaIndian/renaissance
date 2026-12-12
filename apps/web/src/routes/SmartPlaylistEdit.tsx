import {
  emptySmartDefinition,
  smartPreset,
  smartPresetKeys,
} from '@renaissance/core/smart-playlists';
import type { SmartDefinition, SmartPresetKey } from '@renaissance/core/smart-playlists';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams, useSearchParams } from 'react-router';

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
  const mode = useMode();
  const session = useSession();
  const { snapshot, ready } = useLibrary();
  const playlists = useSmartPlaylists();
  const existing = id ? playlists.find((p) => p.id === id) : undefined;
  const preset = params.get('preset');
  const title = existing ? t('smart.editTitle') : t('smart.newTitle');
  usePageTitle(title);

  const initial = useMemo<SmartDefinition>(() => {
    if (existing) {
      const { id: _id, createdAt: _c, updatedAt: _u, ...definition } = existing;
      return definition;
    }
    if (isPreset(preset)) return { ...smartPreset(preset), name: t(`smart.preset.${preset}`) };
    return emptySmartDefinition();
    // The draft starts once; later changes to the saved list do not reset what is being typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existing?.id]);

  if (session.status === 'signedOut') return <SignedOut title={title} />;
  if (id && !existing) return ready ? <EmptyState title={t('smart.notFound')} quiet /> : null;

  return (
    <SmartPlaylistEditor
      key={existing?.id ?? 'new'}
      title={title}
      initial={initial}
      mode={mode}
      genres={snapshot.genres}
      onCancel={() => void navigate(-1)}
      onSave={(definition) => {
        const saved = saveSmartPlaylist(definition, t, existing?.id);
        if (saved) void navigate(`/smart/${encodeURIComponent(saved.id)}`, { replace: true });
      }}
    />
  );
}
