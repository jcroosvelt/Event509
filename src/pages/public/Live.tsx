import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { ArrowLeft, Clapperboard, Eye, ExternalLink, MonitorPlay, Settings2, Ticket, Video } from 'lucide-react';
import { getEvent } from '@/services/api';
import { ApiError } from '@/lib/errors';
import { REACTIONS, stream, type LiveMessage, type StreamState } from '@/services/stream';
import { useAsync, useTitle } from '@/lib/hooks';
import { useApp } from '@/store/app';
import { cx, dateLong, num, time } from '@/lib/format';
import { parseVideo } from '@/lib/video';
import { EventCover } from '@/components/events';
import { LivePlayer } from '@/components/live/LivePlayer';
import { LiveChat } from '@/components/live/LiveChat';
import { BrowserStudio } from '@/components/live/BrowserStudio';
import { inApp } from '@/lib/appBridge';
import { LiveControls } from '@/components/live/LiveControls';
import { Button, IconButton, Loading } from '@/components/ui';
import NotFound from './NotFound';
import type { EventItem } from '@/types';

const btn = 'inline-flex h-11 items-center gap-2 rounded-full px-5 text-sm font-bold';

/** Compte à rebours avant l'ouverture. */
function Countdown({ target }: { target: number }) {
  const { t } = useApp();
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const i = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(i); }, []);
  const s = Math.max(0, Math.round((target - now) / 1000));
  const parts: [number, string][] = [[Math.floor(s / 86400), t('jours')], [Math.floor((s % 86400) / 3600), t('heures')], [Math.floor((s % 3600) / 60), t('minutes')], [s % 60, t('secondes')]];
  return (
    <div role="timer" className="flex justify-center gap-3 sm:gap-5">
      {parts.filter(([n], i) => i > 0 || n > 0).map(([n, l]) => <div key={l} className="min-w-14"><div className="text-3xl font-extrabold tabular-nums sm:text-5xl">{String(n).padStart(2, '0')}</div><div className="text-xs text-white/75">{l}</div></div>)}
    </div>
  );
}

/** Panneau à la place de la vidéo (attente, fin, accès refusé). */
function Stage({ ev, children }: { ev: EventItem; children: React.ReactNode }) {
  return (
    <div className="relative w-full overflow-hidden bg-black text-white lg:rounded-3xl">
      <EventCover event={ev} className="!absolute inset-0 h-full w-full opacity-30 blur-md" />
      <div className="relative grid min-h-56 place-items-center px-5 py-10 text-center sm:aspect-video"><div className="max-w-md space-y-5">{children}</div></div>
    </div>
  );
}

/** Page du direct : lecteur, spectateurs, réactions et chat. Chargée comme un document à part (voir `livePath`). */
export default function Live() {
  const { slug = '' } = useParams();
  const { t, lang, user, toast } = useApp();
  const { data: ev, loading } = useAsync(() => getEvent(slug), [slug]);
  const [st, setSt] = useState<StreamState | null>(null);
  const [error, setError] = useState('');
  const [messages, setMessages] = useState<LiveMessage[]>([]);
  const [elsewhere, setElsewhere] = useState(false);
  const [wide, setWide] = useState(false);
  const [panel, setPanel] = useState(false);
  const [studio, setStudio] = useState(false);
  const [floats, setFloats] = useState<{ id: number; e: string; dx: number; x: number }[]>([]);
  const [target, setTarget] = useState(0);
  const device = useRef(crypto.randomUUID());
  const last = useRef(0);
  const counts = useRef<Record<string, number> | null>(null);
  const floatId = useRef(0);
  useTitle(ev ? t('En direct : {title}', { title: ev.title }) : undefined, { noindex: true, path: `/direct/${slug}` });
  const id = ev?.id;

  const load = useCallback(async () => {
    if (!id) return;
    try {
      const s = await stream.get(id);
      setTarget(Date.now() + s.startsIn);
      setSt(s);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Réseau indisponible');
    }
  }, [id]);
  useEffect(() => { void load(); }, [load, user?.id]);

  const float = useCallback((list: string[]) => {
    const add = list.map((e) => ({ id: ++floatId.current, e, dx: Math.round(Math.random() * 60 - 30), x: 6 + Math.random() * 22 }));
    setFloats((f) => [...f, ...add].slice(-30));
    setTimeout(() => setFloats((f) => f.filter((x) => !add.some((a) => a.id === x.id))), 2700);
  }, []);
  const drop = (ids: number[]) => ids.length && setMessages((m) => m.filter((x) => !ids.includes(x.id)));
  const merge = (list: LiveMessage[]) => list.length && setMessages((m) => [...new Map([...m, ...list].map((x) => [x.id, x])).values()].sort((a, b) => a.id - b.id).slice(-200));

  // Battement : présence, nouveaux messages, spectateurs ; le serveur indique quand revenir
  const canWatch = !!st?.canWatch && !st.appOnly;
  useEffect(() => {
    if (!id || !canWatch || elsewhere) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const dev = device.current;
    const beat = async () => {
      let next = 5000;
      try {
        // Quelques messages déjà vus sont redemandés : deux envois simultanés peuvent arriver dans le désordre
        const p = await stream.pulse(id, dev, Math.max(0, last.current - 5));
        if (stop) return;
        next = p.next;
        last.current = Math.max(last.current, p.messages.at(-1)?.id ?? 0);
        merge(p.messages);
        drop(p.removed);
        const before = counts.current;
        counts.current = p.reactions;
        if (before) float(Object.entries(p.reactions).flatMap(([e, n]) => Array<string>(Math.min(6, Math.max(0, n - (before[e] ?? 0)))).fill(e)));
        setSt((s) => {
          if (!s) return s;
          if (s.status !== p.status || s.open !== p.open) void load();
          return { ...s, viewers: p.viewers, chatOn: p.chatOn, slow: p.slow, pinned: p.pinned, reactions: p.reactions, peak: Math.max(s.peak ?? 0, p.viewers) };
        });
      } catch (e) {
        if (stop) return;
        if (e instanceof ApiError && e.code === 'stream_elsewhere') return setElsewhere(true);
        if (e instanceof ApiError && (e.status === 401 || e.status === 403)) return void load();
        if (e instanceof ApiError && e.status === 429) next = 15_000;
      }
      if (!stop) timer = setTimeout(() => void beat(), next);
    };
    void beat();
    const bye = () => stream.leave(id, dev);
    window.addEventListener('pagehide', bye);
    return () => { stop = true; clearTimeout(timer); window.removeEventListener('pagehide', bye); };
  }, [id, canWatch, elsewhere, load, float]);

  const source = useMemo(() => (st?.url ? parseVideo(st.url) : null), [st?.url]);
  if (loading || (ev?.online && !st && !error)) return <Loading />;
  if (!ev || !ev.online) return <NotFound />;

  const react = async (e: string) => {
    if (source?.kind !== 'embed') float([e]);
    try {
      const r = await stream.react(ev.id, e);
      counts.current = r.reactions;
      setSt((s) => s && { ...s, reactions: r.reactions });
    } catch (err) {
      toast(err instanceof Error ? t(err.message) : t('Réseau indisponible'), 'error');
    }
  };

  const live = st?.status === 'live';
  const playing = canWatch && !!source && !elsewhere;
  // Les services intégrés (YouTube…) interdisent d'afficher quoi que ce soit par-dessus leur lecteur
  const overlay = (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
      {floats.map((f) => <span key={f.id} className="live-rise absolute bottom-16 text-3xl" style={{ right: `${f.x}%`, '--dx': `${f.dx}px` } as React.CSSProperties}>{f.e}</span>)}
    </div>
  );

  return (
    <div className="flex h-[100dvh] flex-col bg-canvas lg:h-auto lg:min-h-screen">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line bg-surface px-3 sm:px-5">
        <a href={`/e/${ev.slug}`} aria-label={t('Retour à l’événement')} className="grid h-11 w-11 shrink-0 place-items-center rounded-full hover:bg-canvas"><ArrowLeft className="h-5 w-5" aria-hidden /></a>
        <h1 className="min-w-0 flex-1 truncate font-bold">{ev.title}</h1>
        {live && <span className="flex shrink-0 items-center gap-1.5 rounded-full bg-red-600 px-2.5 py-1 text-xs font-bold text-white"><span aria-hidden className="h-1.5 w-1.5 animate-pulse rounded-full bg-white motion-reduce:animate-none" /> {t('En direct')}</span>}
        {st && (live || st.viewers > 0) && <span className="flex shrink-0 items-center gap-1.5 text-sm font-semibold tabular-nums text-ink-soft" title={t('Spectateurs en ce moment')}><Eye className="h-4 w-4" aria-hidden /> {num(st.viewers, lang)}<span className="sr-only"> {t('Spectateurs en ce moment')}</span></span>}
        {/* Dans l'application, on filme avec l'écran prévu pour cela */}
        {st?.manage && st.studio && !inApp() && <IconButton tone="soft" label={t('Filmer depuis ce navigateur')} onClick={() => setStudio(true)}><Video className="h-5 w-5" aria-hidden /></IconButton>}
        {st?.manage && <IconButton tone="soft" label={t('Régler le direct')} onClick={() => setPanel(true)}><Settings2 className="h-5 w-5" aria-hidden /></IconButton>}
      </header>

      <main className={cx('mx-auto flex min-h-0 w-full flex-1 flex-col lg:grid lg:gap-5 lg:p-5', wide ? 'max-w-[1800px] lg:grid-cols-1' : 'max-w-[1600px] lg:grid-cols-[minmax(0,1fr)_380px]')}>
        <div className="shrink-0">
          {error ? (
            <Stage ev={ev}><p className="font-semibold">{t(error)}</p><Button onClick={() => void load()}>{t('Réessayer')}</Button></Stage>
          ) : st?.appOnly && st.canWatch ? (
            <Stage ev={ev}>
              <MonitorPlay className="mx-auto h-10 w-10" aria-hidden />
              <h2 className="text-xl font-extrabold">{t('Ce direct Zoom se regarde dans l’application EVENT509')}</h2>
              <p className="text-sm text-white/80">{t('Installez l’application, connectez-vous avec le même compte, puis ouvrez cet événement.')}</p>
              <a href="/telecharger" className={cx(btn, 'bg-brand-grad')}>{t('Télécharger l’application')}</a>
            </Stage>
          ) : !canWatch ? (
            <Stage ev={ev}>
              <Ticket className="mx-auto h-10 w-10" aria-hidden />
              <h2 className="text-xl font-extrabold">{t('Il faut un billet en ligne pour regarder ce direct')}</h2>
              <p className="text-sm text-white/80">{user ? t('Aucun billet en ligne n’est rattaché à votre compte pour cet événement.') : t('Connectez-vous avec le compte ou l’adresse e-mail utilisés pour l’achat.')}</p>
              <div className="flex flex-wrap justify-center gap-2">
                {!user && <a href={`/connexion?next=${encodeURIComponent(`/e/${ev.slug}`)}`} className={cx(btn, 'bg-white text-[#0a0820]')}>{t('Se connecter')}</a>}
                <a href={`/e/${ev.slug}#h-tickets`} className={cx(btn, 'bg-brand-grad')}>{t('Voir les billets')}</a>
              </div>
            </Stage>
          ) : elsewhere ? (
            <Stage ev={ev}>
              <h2 className="text-xl font-extrabold">{t('Le direct est ouvert sur un autre appareil')}</h2>
              <p className="text-sm text-white/80">{t('Chaque billet en ligne permet de regarder sur un écran à la fois.')}</p>
              <Button onClick={() => setElsewhere(false)}>{t('Regarder ici')}</Button>
            </Stage>
          ) : source && source.kind !== 'external' ? (
            <LivePlayer source={source} title={ev.title} live={live} wide={wide} onWide={() => setWide((w) => !w)} overlay={source.kind === 'embed' ? undefined : overlay} />
          ) : source ? (
            <Stage ev={ev}>
              <MonitorPlay className="mx-auto h-10 w-10" aria-hidden />
              <h2 className="text-xl font-extrabold">{t('Ce direct se regarde sur {platform}', { platform: st?.platform ?? '' })}</h2>
              <p className="text-sm text-white/80">{t('Il s’ouvre dans un nouvel onglet. Gardez cette page ouverte pour le chat.')}</p>
              <button type="button" onClick={() => window.open(source.url, '_blank', 'noopener,noreferrer')} className={cx(btn, 'bg-brand-grad')}><ExternalLink className="h-4 w-4" aria-hidden /> {t('Rejoindre')}</button>
            </Stage>
          ) : st?.status === 'ended' ? (
            <Stage ev={ev}><Clapperboard className="mx-auto h-10 w-10" aria-hidden /><h2 className="text-xl font-extrabold">{t('Le direct est terminé.')}</h2><p className="text-sm text-white/80">{t('Merci d’avoir suivi cet événement.')}</p></Stage>
          ) : (
            <Stage ev={ev}>
              <h2 className="text-xl font-extrabold">{t('Le direct commence bientôt')}</h2>
              <Countdown target={target} />
              <p className="text-sm text-white/80">{dateLong(ev.start, lang)} · {time(ev.start, lang)}<br />{t('Cette page s’ouvrira toute seule, 15 minutes avant.')}</p>
            </Stage>
          )}
          {playing && live && (
            <div role="group" aria-label={t('Réagir')} className="flex items-center gap-1 overflow-x-auto px-2 py-1.5 lg:px-0 lg:py-3">
              {REACTIONS.map((e) => (
                <button key={e} type="button" aria-label={t('Réagir avec {emoji}', { emoji: e })} onClick={() => void react(e)} className="flex h-10 shrink-0 items-center gap-1.5 rounded-full bg-surface px-3 text-lg shadow-card transition active:scale-90">
                  {e}{(st?.reactions?.[e] ?? 0) > 0 && <span className="text-xs font-bold tabular-nums text-ink-soft">{num(st!.reactions![e]!, lang)}</span>}
                </button>
              ))}
            </div>
          )}
        </div>
        {canWatch && !elsewhere && st && (
          <LiveChat
            eventId={ev.id} messages={messages} pinned={st.pinned} slow={st.slow ?? 0} open={st.team || (st.open && st.status !== 'ended')} chatOn={st.chatOn !== false} team={!!st.team} manage={!!st.manage}
            onSent={(m) => merge([m])} onRemoved={(x) => drop([x])}
            className={cx('flex-1 lg:h-[calc(100vh-6rem)] lg:flex-none lg:overflow-hidden lg:rounded-3xl lg:shadow-card', wide && 'lg:!h-[520px]')}
          />
        )}
      </main>
      {st?.manage && studio && <BrowserStudio eventId={ev.id} open={studio} onClose={() => setStudio(false)} onChanged={() => void load()} />}
      {st?.manage && panel && <LiveControls eventId={ev.id} state={st} onState={setSt} open={panel} onClose={() => setPanel(false)} />}
    </div>
  );
}
