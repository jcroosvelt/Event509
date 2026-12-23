import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Eye, MonitorPlay, Play } from 'lucide-react';
import { useApp } from '@/store/app';
import { cx, num } from '@/lib/format';
import { livePath } from '@/lib/video';
import { stream, type StreamState } from '@/services/stream';
import { Card, IconBadge } from '@/components/ui';
import type { EventItem } from '@/types';

/** Encadré du direct sur la page de l'événement : bouton « Regarder le live » pour les détenteurs d'un billet en ligne, spectateurs présents. */
export function LiveCard({ ev, onBuy }: { ev: EventItem; onBuy: () => void }) {
  const { t, user, lang } = useApp();
  const [st, setSt] = useState<StreamState | null>(null);
  useEffect(() => {
    const load = () => { if (!document.hidden) stream.get(ev.id).then(setSt).catch(() => {}); };
    load();
    const i = setInterval(load, 30_000);
    return () => clearInterval(i);
  }, [ev.id, user?.id]);
  if (!st) return null;
  const live = st.status === 'live';
  const main = 'inline-flex h-12 items-center gap-2 rounded-full px-6 text-sm font-bold';
  const over = st.status === 'ended';
  return (
    <Card className="flex flex-wrap items-center gap-4">
      <IconBadge tone={live ? 'red' : 'violet'}><MonitorPlay className="h-[18px] w-[18px]" /></IconBadge>
      <div className="min-w-0 flex-1 basis-52">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-bold">
          {live ? t('En direct maintenant') : over ? (st.replay ? t('Rediffusion disponible') : t('Le direct est terminé.')) : t('À suivre en direct, en ligne')}
          {(live || st.viewers > 0) && <span className="flex items-center gap-1.5 text-sm font-semibold tabular-nums text-ink-soft"><Eye className="h-4 w-4" aria-hidden /> {st.viewers > 1 ? t('{n} personnes regardent', { n: num(st.viewers, lang) }) : t('{n} personne regarde', { n: st.viewers })}</span>}
        </div>
        <p className="text-sm text-ink-soft">
          {st.canWatch ? (over ? (st.replay ? t('Votre billet vous permet de revoir la vidéo.') : t('Merci d’avoir suivi cet événement.')) : t('Votre billet vous donne accès au direct et au chat.'))
            : over && !st.replay ? t('Les prochains directs sont annoncés dans l’application.')
            : ev.venue ? t('Vous ne pouvez pas venir ? Prenez un billet en ligne et regardez de chez vous.') : t('Prenez un billet pour regarder le direct et participer au chat.')}
        </p>
      </div>
      {st.canWatch && (!over || st.replay || st.team) ? (
        <a href={livePath(ev.slug)} className={cx(main, live ? 'bg-red-600 text-white' : 'bg-brand-grad text-white')}><Play className="h-4 w-4 fill-current" aria-hidden /> {over ? t('Revoir') : t('Regarder le live')}</a>
      ) : !st.canWatch && !over ? (
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={onBuy} className={cx(main, 'bg-brand-grad text-white')}>{t('Prendre un billet en ligne')}</button>
          {!user && <Link to={`/connexion?next=${encodeURIComponent(`/e/${ev.slug}`)}`} className="text-sm font-semibold text-brand-ink">{t('J’ai déjà un billet')}</Link>}
        </div>
      ) : null}
    </Card>
  );
}
