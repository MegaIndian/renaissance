import {
  EDITABLE,
  MAX_COVER_BYTES,
  COVER_TYPES,
  cleanFields,
  parseNumber,
} from '@renaissance/core/edit';
import type {
  AlbumEditView,
  BulkSet,
  CoverChoice,
  EditField,
  EditFields,
  EditView,
} from '@renaissance/core/edit';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { closeDialog } from '../lib/dialogs';
import type { EditTarget } from '../lib/dialogs';
import { announce, editApi, errorText, readImage, showEdited } from '../lib/edit';
import { toast } from '../lib/toast';
import { Artwork, colorIndex, decorativeAlt } from './Artwork';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import { focusRing } from './focus';

/**
 * The tag editor (F19), admins only: one song, album or artist, written to Jellyfin through the hub
 * with an Undo. The editor opens with the item as the server has it now; a save made after someone
 * else changed it is refused and the editor offers to open it again. Its own chunk.
 */
const inputClass = `min-h-6 w-full rounded-sm border border-input-border bg-background px-2.5 py-1.5 text-body text-foreground ${focusRing}`;
const labelClass = 'flex flex-col gap-1 text-label font-medium';

export function EditInfo({ target }: { target: EditTarget }) {
  const { t } = useTranslation();
  const query = useQuery({
    queryKey: ['edit', target.kind, target.id],
    queryFn: () => editApi.open(target.kind, target.id),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  return (
    <Dialog
      title={t(`edit.title.${target.kind}`, { title: target.title })}
      description={t('edit.note')}
      onClose={closeDialog}
      wide
    >
      {query.data ? (
        <EditForm
          key={query.data.stamp}
          view={query.data}
          title={target.title}
          reopen={() => void query.refetch()}
        />
      ) : query.error ? (
        <p role="alert" className="text-body text-danger">
          {errorText(query.error, t)}
        </p>
      ) : (
        <p role="status" className="text-caption text-muted-foreground">
          {t('edit.opening')}
        </p>
      )}
    </Dialog>
  );
}

/** A form's state for one field, as typed: numbers stay text until saved. */
type Draft = Partial<Record<EditField, string | string[]>>;

function draftOf(fields: EditFields): Draft {
  const out: Draft = {};
  for (const [key, value] of Object.entries(fields) as [EditField, unknown][]) {
    out[key] = Array.isArray(value) ? [...value] : value === null ? '' : String(value);
  }
  return out;
}

function fieldsOf(draft: Draft): EditFields {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(draft) as [EditField, string | string[]][]) {
    if (Array.isArray(value)) out[key] = value;
    else if (key === 'track' || key === 'disc' || key === 'year') out[key] = parseNumber(value);
    else out[key] = value;
  }
  return out as EditFields;
}

const LIST_FIELDS = new Set<EditField>(['artists', 'albumArtists', 'genres']);
const NUMBER_FIELDS = new Set<EditField>(['track', 'disc', 'year']);

function EditForm({ view, title, reopen }: { view: EditView; title: string; reopen: () => void }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Draft>(() => draftOf(view.fields));
  const [wrong, setWrong] = useState<EditField | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ text: string; changed: boolean } | null>(null);
  const id = useId();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    // Only the fields the admin touched are sent: a stored value the tidying would change (two
    // spaces, a genre twice) is not rewritten by a save that was about another field.
    const opened = draftOf(view.fields);
    const touched: Draft = {};
    for (const [key, value] of Object.entries(draft) as [EditField, string | string[]][]) {
      if (JSON.stringify(value) !== JSON.stringify(opened[key])) touched[key] = value;
    }
    const checked = cleanFields(view.kind, fieldsOf(touched));
    if (!checked.ok) {
      setWrong(checked.field);
      document.getElementById(`${id}-${checked.field}`)?.focus();
      return;
    }
    setWrong(null);
    if (!Object.keys(checked.fields).length) {
      closeDialog();
      toast(t('edit.nothingChanged'));
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const result = await editApi.save(view, checked.fields);
      await showEdited(result.items, queryClient);
      closeDialog();
      announce(result, t('edit.saved', { title: checked.fields.title ?? title }), t, queryClient);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'invalid' && (error as { field?: string }).field)
        setWrong((error as { field: EditField }).field);
      setProblem({ text: errorText(error, t), changed: code === 'changed' });
      setBusy(false);
    }
  };

  const fields = EDITABLE[view.kind];
  const numbers = fields.filter((f) => NUMBER_FIELDS.has(f));
  return (
    <form className="flex flex-col gap-3" onSubmit={(event) => void submit(event)} noValidate>
      {view.kind === 'album' ? <CoverPicker view={view} title={title} /> : null}
      {fields
        .filter((f) => !NUMBER_FIELDS.has(f))
        .map((field) =>
          LIST_FIELDS.has(field) ? (
            <ChipsInput
              key={field}
              id={`${id}-${field}`}
              label={t(`edit.fields.${field}`)}
              values={(draft[field] as string[] | undefined) ?? []}
              onChange={(values) => setDraft((d) => ({ ...d, [field]: values }))}
              error={wrong === field ? t(`edit.check.${field}`) : undefined}
            />
          ) : (
            <TextField
              key={field}
              id={`${id}-${field}`}
              label={t(
                field === 'title' ? `edit.fields.${view.kind}Title` : `edit.fields.${field}`,
              )}
              value={(draft[field] as string | undefined) ?? ''}
              onChange={(value) => setDraft((d) => ({ ...d, [field]: value }))}
              error={wrong === field ? t(`edit.check.${field}`) : undefined}
            />
          ),
        )}
      {numbers.length ? (
        <div className="grid grid-cols-3 gap-2">
          {numbers.map((field) => (
            <TextField
              key={field}
              id={`${id}-${field}`}
              label={t(`edit.fields.${field}`)}
              value={(draft[field] as string | undefined) ?? ''}
              numeric
              onChange={(value) => setDraft((d) => ({ ...d, [field]: value }))}
              error={wrong === field ? t(`edit.check.${field}`) : undefined}
            />
          ))}
        </div>
      ) : null}
      {problem ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-body text-danger">
          <span>{problem.text}</span>
          {problem.changed ? (
            <Button tone="secondary" onClick={reopen}>
              <Icon name="refresh" className="size-4" />
              {t('edit.reopen')}
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button tone="ghost" onClick={closeDialog}>
          {t('edit.cancel')}
        </Button>
        <Button type="submit" tone="primary" disabled={busy}>
          {busy ? t('edit.saving') : t('edit.save')}
        </Button>
      </div>
    </form>
  );
}

function TextField({
  id,
  label,
  value,
  onChange,
  error,
  numeric = false,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | undefined;
  numeric?: boolean;
}) {
  return (
    <label className={labelClass} htmlFor={id}>
      {label}
      <input
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        inputMode={numeric ? 'numeric' : undefined}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        className={inputClass}
      />
      {error ? (
        <span id={`${id}-error`} className="text-caption font-normal text-danger">
          {error}
        </span>
      ) : null}
    </label>
  );
}

/** A list of names as chips: Enter adds what is typed, each chip has its remove button. */
export function ChipsInput({
  id,
  label,
  values,
  onChange,
  error,
}: {
  id: string;
  label: string;
  values: string[];
  onChange: (values: string[]) => void;
  error?: string | undefined;
}) {
  const { t } = useTranslation();
  const [typed, setTyped] = useState('');
  // A name may hold a comma ("Tyler, The Creator"): only Enter or leaving the field adds it.
  const add = () => {
    const name = typed.trim();
    if (!name) return;
    if (!values.some((v) => v.toLowerCase() === name.toLowerCase())) onChange([...values, name]);
    setTyped('');
  };
  return (
    <div className="flex flex-col gap-1">
      <label className="text-label font-medium" htmlFor={id}>
        {label}
      </label>
      <div className="flex flex-wrap items-center gap-1.5 rounded-sm border border-input-border bg-background p-1.5">
        {values.map((value) => (
          <span
            key={value}
            className="inline-flex min-h-6 items-center gap-1 rounded-pill border border-border bg-secondary py-0.5 pr-0.5 pl-2.5 text-caption text-secondary-foreground"
          >
            {value}
            <button
              type="button"
              aria-label={t('edit.remove', { name: value })}
              onClick={() => onChange(values.filter((v) => v !== value))}
              className={`grid size-6 place-items-center rounded-pill text-muted-foreground hover:text-foreground ${focusRing}`}
            >
              <Icon name="close" className="size-3" />
            </button>
          </span>
        ))}
        <input
          id={id}
          value={typed}
          placeholder={t('edit.addName')}
          onChange={(event) => setTyped(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              if (!typed.trim()) return;
              event.preventDefault();
              add();
            } else if (event.key === 'Backspace' && !typed && values.length) {
              onChange(values.slice(0, -1));
            }
          }}
          onBlur={add}
          aria-invalid={error ? true : undefined}
          className={`min-h-6 min-w-24 flex-1 rounded-sm bg-transparent px-1 text-body text-foreground ${focusRing}`}
        />
      </div>
      {error ? <span className="text-caption text-danger">{error}</span> : null}
    </div>
  );
}

/** An album's cover: upload a picture, or pick one from MusicBrainz or Deezer. Applied at once. */
function CoverPicker({ view, title }: { view: EditView; title: string }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const file = useRef<HTMLInputElement>(null);
  const [looking, setLooking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [hasCover, setHasCover] = useState(!!view.hasCover);
  /** Bumped on each new cover so the preview shows it, not the browser's copy of the old one. */
  const [shown, setShown] = useState(0);
  const covers = useQuery({
    queryKey: ['edit', 'covers', view.id],
    queryFn: () => editApi.covers(view.id),
    enabled: looking,
    retry: false,
  });

  const apply = async (input: Parameters<typeof editApi.cover>[2]) => {
    setBusy(true);
    setProblem(null);
    try {
      const result = await editApi.cover(view.id, view.stamp, input);
      await showEdited(result.items, queryClient, { cover: true });
      // The dialog stays open: fields typed before the cover was picked are not lost.
      setHasCover(true);
      setShown((n) => n + 1);
      setBusy(false);
      setLooking(false);
      announce(result, t('edit.coverSet', { title }), t, queryClient, { cover: true });
    } catch (error) {
      setProblem(errorText(error, t));
      setBusy(false);
    }
  };

  const upload = async (picked: File | undefined) => {
    if (!picked) return;
    if (!(COVER_TYPES as readonly string[]).includes(picked.type)) {
      setProblem(t('edit.coverRefused'));
      return;
    }
    if (picked.size > MAX_COVER_BYTES) {
      setProblem(t('edit.coverTooBig'));
      return;
    }
    await apply({ image: await readImage(picked) });
  };

  return (
    <section className="flex flex-col gap-2" aria-label={t('edit.cover')}>
      <div className="flex items-end gap-3">
        <div className="w-20 shrink-0">
          <Artwork
            key={shown}
            imageId={hasCover ? view.id : undefined}
            label={title}
            index={colorIndex(view.id)}
            size="sm"
          />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button tone="secondary" disabled={busy} onClick={() => file.current?.click()}>
            <Icon name="arrowUp" className="size-4" />
            {t('edit.coverUpload')}
          </Button>
          <Button tone="secondary" disabled={busy || looking} onClick={() => setLooking(true)}>
            <Icon name="search" className="size-4" />
            {t('edit.coverFind')}
          </Button>
          <input
            ref={file}
            type="file"
            accept={COVER_TYPES.join(',')}
            className="hidden"
            aria-label={t('edit.coverUpload')}
            onChange={(event) => void upload(event.target.files?.[0])}
          />
        </div>
      </div>
      {looking ? (
        <CoverList query={covers} busy={busy} onPick={(c) => void apply({ url: c.url })} />
      ) : null}
      {problem ? (
        <p role="alert" className="text-body text-danger">
          {problem}
        </p>
      ) : null}
    </section>
  );
}

function CoverList({
  query,
  busy,
  onPick,
}: {
  query: { data?: CoverChoice[] | undefined; error: unknown; isLoading: boolean };
  busy: boolean;
  onPick: (cover: CoverChoice) => void;
}) {
  const { t } = useTranslation();
  if (query.isLoading)
    return (
      <p role="status" className="text-caption text-muted-foreground">
        {t('edit.coverLooking')}
      </p>
    );
  if (query.error)
    return (
      <p role="alert" className="text-body text-danger">
        {errorText(query.error, t)}
      </p>
    );
  if (!query.data?.length)
    return <p className="text-caption text-muted-foreground">{t('edit.coverNone')}</p>;
  return (
    <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4">
      {query.data.map((cover) => (
        <CoverTile key={cover.url} cover={cover} busy={busy} onPick={onPick} />
      ))}
    </ul>
  );
}

/** One cover to pick; a release group the Cover Art Archive has no picture for is left out. */
function CoverTile({
  cover,
  busy,
  onPick,
}: {
  cover: CoverChoice;
  busy: boolean;
  onPick: (cover: CoverChoice) => void;
}) {
  const { t } = useTranslation();
  const [missing, setMissing] = useState(false);
  if (missing) return null;
  return (
    <li>
      <button
        type="button"
        disabled={busy}
        onClick={() => onPick(cover)}
        aria-label={t('edit.coverUse', {
          source: t(`edit.source.${cover.source}`),
          title: cover.title,
          artist: cover.artist,
        })}
        className={`flex w-full flex-col gap-1 rounded-sm text-left ${focusRing}`}
      >
        <img
          src={cover.thumb}
          alt={decorativeAlt}
          loading="lazy"
          onError={() => setMissing(true)}
          className="aspect-square w-full rounded-sm border border-border object-cover"
        />
        <span className="truncate text-caption text-muted-foreground">
          {t(`edit.source.${cover.source}`)}
          {cover.year ? ` · ${cover.year}` : ''}
        </span>
      </button>
    </li>
  );
}

/**
 * Every song of an album at once: album artists, year and genres set for all (each only when its
 * box is ticked), and the tracks numbered 1 to N in the order shown, per disc.
 */
export function EditSongs({ albumId, title }: { albumId: string; title: string }) {
  const { t } = useTranslation();
  const query = useQuery({
    queryKey: ['edit', 'albumSongs', albumId],
    queryFn: () => editApi.album(albumId),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const key = query.data
    ? [query.data.album.stamp, ...query.data.songs.map((s) => s.stamp)].join('.')
    : '';
  return (
    <Dialog
      title={t('edit.title.songs', { title })}
      description={t('edit.note')}
      onClose={closeDialog}
      wide
    >
      {query.data ? (
        <SongsForm key={key} data={query.data} reopen={() => void query.refetch()} />
      ) : query.error ? (
        <p role="alert" className="text-body text-danger">
          {errorText(query.error, t)}
        </p>
      ) : (
        <p role="status" className="text-caption text-muted-foreground">
          {t('edit.opening')}
        </p>
      )}
    </Dialog>
  );
}

const byDiscAndTrack = (a: EditView, b: EditView): number =>
  (a.fields.disc ?? 1) - (b.fields.disc ?? 1) ||
  (a.fields.track ?? 9999) - (b.fields.track ?? 9999);

function SongsForm({ data, reopen }: { data: AlbumEditView; reopen: () => void }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const id = useId();
  const album = data.album.fields;
  const [on, setOn] = useState({ albumArtists: false, year: false, genres: false });
  const [albumArtists, setAlbumArtists] = useState<string[]>(album.albumArtists ?? []);
  const [year, setYear] = useState(
    album.year === null || album.year === undefined ? '' : String(album.year),
  );
  const [genres, setGenres] = useState<string[]>(album.genres ?? []);
  const [order, setOrder] = useState<EditView[]>(() => [...data.songs].sort(byDiscAndTrack));
  const [renumber, setRenumber] = useState(false);
  const [wrong, setWrong] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ text: string; changed: boolean } | null>(null);

  const move = (index: number, by: -1 | 1) => {
    const next = [...order];
    const [song] = next.splice(index, 1);
    if (!song) return;
    next.splice(index + by, 0, song);
    setOrder(next);
    setRenumber(true);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const set: BulkSet = {};
    if (on.albumArtists) set.albumArtists = albumArtists;
    if (on.genres) set.genres = genres;
    if (on.year) {
      const parsed = parseNumber(year);
      const checked = cleanFields('song', { year: parsed });
      if (!checked.ok) {
        setWrong(true);
        document.getElementById(`${id}-year`)?.focus();
        return;
      }
      set.year = parsed;
    }
    setWrong(false);
    setBusy(true);
    setProblem(null);
    try {
      const result = await editApi.bulk(data.album.id, {
        albumStamp: data.album.stamp,
        stamps: Object.fromEntries(data.songs.map((s) => [s.id, s.stamp])),
        set,
        ...(renumber ? { order: order.map((s) => s.id) } : {}),
      });
      await showEdited(result.items, queryClient);
      closeDialog();
      const songs = result.items.filter((i) => i.kind === 'song').length;
      announce(result, t('edit.savedSongs', { count: songs }), t, queryClient);
    } catch (error) {
      setProblem({
        text: errorText(error, t),
        changed: (error as { code?: string }).code === 'changed',
      });
      setBusy(false);
    }
  };

  const toggle = (key: keyof typeof on) => (
    <input
      type="checkbox"
      checked={on[key]}
      onChange={(event) => setOn((o) => ({ ...o, [key]: event.target.checked }))}
      className={`size-4 accent-primary ${focusRing}`}
    />
  );

  return (
    <form className="flex flex-col gap-3" onSubmit={(event) => void submit(event)} noValidate>
      <fieldset className="flex flex-col gap-3">
        <legend className="pb-1 text-label font-medium">{t('edit.setForAll')}</legend>
        <label className="flex items-center gap-2 text-body">
          {toggle('albumArtists')}
          {t('edit.fields.albumArtists')}
        </label>
        {on.albumArtists ? (
          <ChipsInput
            id={`${id}-albumArtists`}
            label={t('edit.fields.albumArtists')}
            values={albumArtists}
            onChange={setAlbumArtists}
          />
        ) : null}
        <label className="flex items-center gap-2 text-body">
          {toggle('year')}
          {t('edit.fields.year')}
        </label>
        {on.year ? (
          <TextField
            id={`${id}-year`}
            label={t('edit.fields.year')}
            value={year}
            numeric
            onChange={setYear}
            error={wrong ? t('edit.check.year') : undefined}
          />
        ) : null}
        <label className="flex items-center gap-2 text-body">
          {toggle('genres')}
          {t('edit.fields.genres')}
        </label>
        {on.genres ? (
          <ChipsInput
            id={`${id}-genres`}
            label={t('edit.fields.genres')}
            values={genres}
            onChange={setGenres}
          />
        ) : null}
      </fieldset>
      <fieldset className="flex flex-col gap-2">
        <legend className="pb-1 text-label font-medium">{t('edit.order')}</legend>
        <label className="flex items-center gap-2 text-body">
          <input
            type="checkbox"
            checked={renumber}
            onChange={(event) => setRenumber(event.target.checked)}
            className={`size-4 accent-primary ${focusRing}`}
          />
          {t('edit.renumber', { count: order.length })}
        </label>
        <ol className="flex flex-col divide-y divide-border rounded-sm border border-border">
          {order.map((song, index) => {
            const name = song.fields.title || t('library.untitled');
            return (
              <li key={song.id} className="flex items-center gap-2 px-2 py-1">
                <span className="w-10 shrink-0 text-caption text-muted-foreground tabular-nums">
                  {song.fields.disc && song.fields.disc > 1 ? `${song.fields.disc}-` : ''}
                  {song.fields.track ?? '–'}
                </span>
                <span className="min-w-0 flex-1 truncate text-body">{name}</span>
                <button
                  type="button"
                  aria-label={t('edit.moveUp', { title: name })}
                  disabled={index === 0}
                  onClick={() => move(index, -1)}
                  className={`grid size-8 place-items-center rounded-pill text-muted-foreground hover:text-foreground disabled:opacity-40 ${focusRing}`}
                >
                  <Icon name="chevronUp" className="size-4" />
                </button>
                <button
                  type="button"
                  aria-label={t('edit.moveDown', { title: name })}
                  disabled={index === order.length - 1}
                  onClick={() => move(index, 1)}
                  className={`grid size-8 place-items-center rounded-pill text-muted-foreground hover:text-foreground disabled:opacity-40 ${focusRing}`}
                >
                  <Icon name="chevronDown" className="size-4" />
                </button>
              </li>
            );
          })}
        </ol>
      </fieldset>
      {problem ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-body text-danger">
          <span>{problem.text}</span>
          {problem.changed ? (
            <Button tone="secondary" onClick={reopen}>
              <Icon name="refresh" className="size-4" />
              {t('edit.reopen')}
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button tone="ghost" onClick={closeDialog}>
          {t('edit.cancel')}
        </Button>
        <Button
          type="submit"
          tone="primary"
          disabled={busy || (!renumber && !on.albumArtists && !on.year && !on.genres)}
        >
          {busy ? t('edit.saving') : t('edit.saveSongs')}
        </Button>
      </div>
    </form>
  );
}
