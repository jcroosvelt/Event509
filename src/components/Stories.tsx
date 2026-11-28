import { useCallback, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useApp } from '@/store/app';
import { getStories, markStorySeen, type StoryGroup } from '@/services/community';
import { MediaGrid, StyledText } from '@/components/PostMedia';
import { relative, cx } from '@/lib/format';
import { Avatar } from '@/components/ui';

const SECONDS = 6;

/** Rangée de stories (organisations suivies) : anneau coloré = pas encore vue. Touchez pour ouvrir ; touche à droite/gauche pour avancer/reculer. */
export function StoriesBar({ groups: given, reload }: { groups?: StoryGroup[]; reload?: () => void }) {
  const { t } = useApp();
  const [own, setOwn] = useState<StoryGroup[] | null>(null);
  const groups = given ?? own;
  const [open, setOpen] = useState<number | null>(null);
  const load = useCallback(() => { getStories().then(setOwn).catch(() => setOwn([])); }, []);
  useEffect(() => { if (!given) load(); }, [given, load]);
  if (!groups?.length) return null;
  const close = () => { setOpen(null); (reload ?? load)(); };
  return (
    <>
      <ul className="mb-5 flex gap-3 overflow-x-auto pb-1" aria-label={t('Stories')}>
        {groups.map((g, i) => (
          <li key={g.org.id} className="w-[68px] shrink-0 text-center">
            <button type="button" onClick={() => setOpen(i)} className="block w-full" aria-label={t('Voir les stories de {name}', { name: g.org.name })}>
              <span className={cx('mx-auto block h-16 w-16 rounded-full p-[3px]', g.seen ? 'bg-line' : 'bg-brand-grad')}>
                <span className="block h-full w-full rounded-full bg-surface p-[2px]"><Avatar name={g.org.name} src={g.org.logo} size={52} /></span>
              </span>
              <span className="mt-1 block truncate text-[11px] font-semibold">{g.org.name}</span>
            </button>
          </li>
        ))}
      </ul>
      {open !== null && <StoryViewer groups={groups} start={open} onClose={close} />}
    </>
  );
}

function StoryViewer({ groups, start, onClose }: { groups: StoryGroup[]; start: number; onClose: () => void }) {
  const { t, lang, user } = useApp();
  const [gi, setGi] = useState(start);
  const [ii, setIi] = useState(0);
  const g = groups[gi]!;
  const item = g.items[ii]!;
  const hasVideo = item.media.some((m) => m.kind === 'video');
  const timer = useRef<number | undefined>(undefined);
  const next = useCallback(() => {
    if (ii < g.items.length - 1) setIi(ii + 1);
    else if (gi < groups.length - 1) { setGi(gi + 1); setIi(0); }
    else onClose();
  }, [ii, gi, g.items.length, groups.length, onClose]);
  const prev = () => {
    if (ii > 0) setIi(ii - 1);
    else if (gi > 0) { setGi(gi - 1); setIi(0); }
  };
  // Marque la story comme vue ; avance seule après 6 s (sauf vidéo : on laisse la personne la regarder)
  useEffect(() => {
    if (user) void markStorySeen(item.id).catch(() => {});
    if (!hasVideo) timer.current = window.setTimeout(next, SECONDS * 1000);
    return () => window.clearTimeout(timer.current);
  }, [item.id, hasVideo, next, user]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); if (e.key === 'ArrowRight') next(); if (e.key === 'ArrowLeft') prev(); };
    document.addEventListener('keydown', k);
    return () => document.removeEventListener('keydown', k);
  });
  return (
    <div role="dialog" aria-modal="true" aria-label={t('Stories de {name}', { name: g.org.name })} className="fixed inset-0 z-[100] flex items-center justify-center bg-black/95">
      <div className="relative flex h-full w-full max-w-md flex-col bg-navy text-white sm:h-[90vh] sm:rounded-3xl">
        <div className="flex gap-1 px-3 pt-3" aria-hidden>
          {g.items.map((x, i) => (
            <span key={x.id} className="h-1 flex-1 overflow-hidden rounded-full bg-white/30">
              <span className={cx('block h-full bg-white', i < ii && 'w-full', i === ii && !hasVideo && 'animate-[storybar_6s_linear_forwards]', i === ii && hasVideo && 'w-full')} />
            </span>
          ))}
        </div>
        <div className="flex items-center gap-3 px-4 py-3">
          <Avatar name={g.org.name} src={g.org.logo} size={36} />
          <div className="min-w-0 flex-1"><p className="truncate text-sm font-bold">{g.org.name}</p><p className="text-xs text-white/70">{relative(item.createdAt, lang)}</p></div>
          <button type="button" onClick={onClose} aria-label={t('Fermer')} className="grid h-10 w-10 place-items-center rounded-full bg-white/10"><X className="h-5 w-5" aria-hidden /></button>
        </div>
        <div className="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-4 pb-8">
          <div className="w-full text-ink">
            {item.body && (item.media.length ? <p className="mb-2 whitespace-pre-wrap rounded-2xl bg-white/10 p-3 text-center text-lg text-white">{item.body}</p> : <StyledText text={item.body} style={item.style} />)}
            <MediaGrid media={item.media} />
          </div>
          {item.event && <a href={`/e/${item.event.slug}`} className="mt-4 rounded-full bg-white px-5 py-2 text-sm font-bold text-navy">{item.event.title}</a>}
          {/* Zones tactiles : gauche = précédent, droite = suivant (la vidéo garde ses commandes) */}
          <button type="button" className={cx('absolute inset-y-0 left-0 w-1/4', hasVideo && 'bottom-24')} onClick={prev} aria-label={t('Précédent')} />
          <button type="button" className={cx('absolute inset-y-0 right-0 w-1/4', hasVideo && 'bottom-24')} onClick={next} aria-label={t('Suivant')} />
        </div>
      </div>
    </div>
  );
}
