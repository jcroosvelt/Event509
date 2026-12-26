import { useCallback, useEffect, useState } from 'react';
import { Heart, Send, X } from 'lucide-react';
import { useApp } from '@/store/app';
import { getStories, likePost, markStorySeen, type StoryGroup } from '@/services/community';
import { startConversation } from '@/services/social';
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

const REACTIONS = ['❤️', '😂', '😮', '😢', '👏', '🔥'];

/** Une page de story : une publication et un de ses médias (ou aucun : texte seul). */
const slidesOf = (g: StoryGroup) => g.items.flatMap((item) => {
  const files = item.media.filter((m) => m.kind !== 'sticker');
  const stickers = item.media.filter((m) => m.kind === 'sticker').map((m) => m.sticker).join(' ');
  return (files.length ? files : [undefined]).map((media) => ({ item, media, stickers }));
});

/** Lecteur plein écran façon Facebook / Instagram : photo ou vidéo entière, message, réactions et « j'aime » en bas. */
export function StoryViewer({ groups, start, onClose }: { groups: StoryGroup[]; start: number; onClose: () => void }) {
  const { t, lang, user } = useApp();
  const [pos, setPos] = useState({ g: start, i: 0 });
  const [text, setText] = useState('');
  const [writing, setWriting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState('');
  const [likes, setLikes] = useState<Record<string, boolean>>({});
  const g = groups[pos.g]!;
  const slides = slidesOf(g);
  const slide = slides[Math.min(pos.i, slides.length - 1)]!;
  const { item, media } = slide;
  const video = media?.kind === 'video';
  const liked = likes[item.id] ?? item.liked;
  // Messages privés : seulement avec une organisation, jamais avec soi-même
  const canWrite = !item.mine && !g.org.id.startsWith('u:');

  const next = useCallback(() => {
    setText('');
    if (pos.i < slides.length - 1) setPos({ g: pos.g, i: pos.i + 1 });
    else if (pos.g < groups.length - 1) setPos({ g: pos.g + 1, i: 0 });
    else onClose();
  }, [pos, slides.length, groups.length, onClose]);
  const prev = () => {
    setText('');
    if (pos.i > 0) setPos({ g: pos.g, i: pos.i - 1 });
    else if (pos.g > 0) setPos({ g: pos.g - 1, i: slidesOf(groups[pos.g - 1]!).length - 1 });
  };
  useEffect(() => { if (user) void markStorySeen(item.id).catch(() => {}); }, [item.id, user]);
  // Une photo reste 6 s (en pause pendant qu'on écrit) ; une vidéo avance à sa fin
  useEffect(() => {
    if (video || writing) return;
    const timer = window.setTimeout(next, SECONDS * 1000);
    return () => window.clearTimeout(timer);
  }, [item.id, media?.id, video, writing, next]);
  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash(''), 2000);
    return () => window.clearTimeout(timer);
  }, [flash]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (writing) return;
      if (e.key === 'ArrowRight') next();
      if (e.key === 'ArrowLeft') prev();
    };
    document.addEventListener('keydown', k);
    return () => document.removeEventListener('keydown', k);
  });

  const send = async (value: string) => {
    const body = value.trim();
    if (!body || busy) return;
    if (!user) { setFlash(t('Connectez-vous pour envoyer un message')); return; }
    setBusy(true);
    try {
      await startConversation(g.org.id, `${t('Réponse à votre story')} : ${body}`, item.event?.id);
      setText('');
      setFlash(t('Envoyé'));
    } catch (e) {
      setFlash(e instanceof Error ? e.message : t('Action impossible. Réessayez.'));
    } finally {
      setBusy(false);
    }
  };
  const like = async () => {
    if (!user) { setFlash(t('Connectez-vous pour aimer')); return; }
    const on = !liked;
    setLikes((l) => ({ ...l, [item.id]: on }));
    try { await likePost(item.id, on); } catch { setLikes((l) => ({ ...l, [item.id]: !on })); setFlash(t('Action impossible. Réessayez.')); }
  };

  return (
    <div role="dialog" aria-modal="true" aria-label={t('Stories de {name}', { name: g.org.name })} className="fixed inset-0 z-[100] flex items-center justify-center bg-black">
      <div className="relative flex h-full w-full max-w-md flex-col bg-black text-white sm:h-[92vh]">
        <div className="relative min-h-0 flex-1">
          {media ? (video
            // eslint-disable-next-line jsx-a11y/media-has-caption -- vidéos envoyées par les membres : aucune piste de sous-titres
            ? <video key={media.id} src={media.url} autoPlay controls playsInline onEnded={next} className="h-full w-full object-contain" />
            : <img key={media.id} src={media.url} alt={item.body || t('Story')} className="h-full w-full object-contain" />) : (
            <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
              {item.body && <p className="whitespace-pre-wrap text-2xl font-extrabold">{item.body}</p>}
              {slide.stickers && <p className="text-7xl" aria-hidden>{slide.stickers}</p>}
            </div>
          )}
          {/* Zones tactiles : gauche = précédent, droite = suivant (la vidéo garde ses commandes) */}
          <button type="button" className={cx('absolute left-0 top-20 w-1/4', video ? 'bottom-24' : 'bottom-0')} onClick={prev} aria-label={t('Précédent')} />
          <button type="button" className={cx('absolute right-0 top-20 w-1/4', video ? 'bottom-24' : 'bottom-0')} onClick={next} aria-label={t('Suivant')} />
          <div className="absolute inset-x-0 top-0 bg-gradient-to-b from-black/80 to-transparent px-3 pb-6 pt-3">
            <div className="flex gap-1" aria-hidden>
              {slides.map((x, i) => (
                <span key={`${x.item.id}-${x.media?.id ?? i}`} className="h-1 flex-1 overflow-hidden rounded-full bg-white/30">
                  <span className={cx('block h-full bg-white', i < pos.i && 'w-full', i === pos.i && !video && 'animate-[storybar_6s_linear_forwards]', i === pos.i && video && 'w-full')} style={writing ? { animationPlayState: 'paused' } : undefined} />
                </span>
              ))}
            </div>
            <div className="mt-3 flex items-center gap-3">
              <Avatar name={g.org.name} src={g.org.logo} size={36} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-bold">{g.org.name}</p>
                <p className="truncate text-xs text-white/70">{relative(item.createdAt, lang)}{item.event && <> · <a href={`/e/${item.event.slug}`} className="underline">{item.event.title}</a></>}</p>
              </div>
              <button type="button" onClick={onClose} aria-label={t('Fermer')} className="grid h-10 w-10 place-items-center rounded-full bg-white/10"><X className="h-5 w-5" aria-hidden /></button>
            </div>
          </div>
          {media && (item.body || slide.stickers) && (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 to-transparent px-4 pb-3 pt-8 text-center">
              {slide.stickers && <p className="text-4xl" aria-hidden>{slide.stickers}</p>}
              {item.body && <p className="line-clamp-5 whitespace-pre-wrap text-lg font-bold">{item.body}</p>}
            </div>
          )}
          {flash && <p role="status" className="absolute left-1/2 top-1/2 -translate-x-1/2 rounded-full bg-black/85 px-4 py-2 text-sm font-bold">{flash}</p>}
        </div>
        {canWrite && (
          <div className="flex justify-evenly pt-2">
            {REACTIONS.map((r) => <button key={r} type="button" aria-label={t('Réagir avec {emoji}', { emoji: r })} onClick={() => void send(r)} className="p-1 text-2xl transition hover:scale-125">{r}</button>)}
          </div>
        )}
        <form className="flex items-center gap-2 px-3 py-3" onSubmit={(e) => { e.preventDefault(); void send(text); }}>
          {canWrite ? (
            <input value={text} maxLength={900} onChange={(e) => setText(e.target.value)} onFocus={() => setWriting(true)} onBlur={() => setWriting(false)} aria-label={t('Envoyer un message…')} placeholder={t('Envoyer un message…')} className="h-11 min-w-0 flex-1 rounded-full border border-white/50 bg-transparent px-4 text-sm text-white outline-none placeholder:text-white/60 focus:border-white" />
          ) : <span className="flex-1" />}
          {canWrite && text.trim() ? (
            <button type="submit" disabled={busy} aria-label={t('Envoyer')} className="grid h-11 w-11 place-items-center rounded-full"><Send className="h-6 w-6" aria-hidden /></button>
          ) : (
            <button type="button" aria-pressed={liked} aria-label={t('Aimer')} onClick={() => void like()} className="grid h-11 w-11 place-items-center rounded-full"><Heart className={cx('h-7 w-7', liked && 'fill-red-500 text-red-500')} aria-hidden /></button>
          )}
        </form>
      </div>
    </div>
  );
}
