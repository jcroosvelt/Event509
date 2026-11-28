import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, BarChart3, Printer, Star, Ticket, UserCheck, Users } from 'lucide-react';
import { getEventReport } from '@/services/community';
import { useAsync, useTitle } from '@/lib/hooks';
import { useApp } from '@/store/app';
import { dateShort, moneyRaw, num, time } from '@/lib/format';
import { Button, Card, Loading, PageHeader, ProgressBar, StatCard } from '@/components/ui';
import NotFound from '../public/NotFound';
import type { DisplayCurrency } from '@/types';

/** Rapport après événement : ventes, présence, pic d'arrivée, fidèles, avis. Imprimable (enregistrer en PDF). */
export default function EventReport() {
  const { id = '' } = useParams();
  const { t, lang } = useApp();
  const { data: r, loading } = useAsync(() => getEventReport(id), [id]);
  useTitle(r ? t('Rapport — {event}', { event: r.event.title }) : t('Rapport'));
  if (loading) return <Loading />;
  if (!r) return <NotFound />;
  const cur = r.event.currency as DisplayCurrency;
  const maxDay = Math.max(1, ...r.sales.daily.map((d) => d.tickets));
  const maxBucket = Math.max(1, ...r.attendance.series.map((b) => b.n));
  return (
    <div className="space-y-6">
      <Link to="/organisateur/evenements" className="inline-flex items-center gap-2 text-sm font-semibold text-ink-soft print:hidden"><ArrowLeft className="h-4 w-4" aria-hidden /> {t('Événements')}</Link>
      <PageHeader
        title={t('Rapport — {event}', { event: r.event.title })}
        subtitle={`${dateShort(r.event.start, lang)} · ${r.ended ? t('Événement terminé') : t('Chiffres provisoires : l’événement n’est pas terminé')}`}
        actions={<Button variant="outline" onClick={() => window.print()} className="print:hidden"><Printer className="h-4 w-4" aria-hidden /> {t('Imprimer / PDF')}</Button>}
      />
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard label={t('Billets vendus')} value={num(r.sales.tickets, lang)} icon={<Ticket className="h-[18px] w-[18px]" />} tone="green" />
        <StatCard label={t('Ventes (billets, après réductions)')} value={moneyRaw(r.sales.gross, cur, lang)} icon={<BarChart3 className="h-[18px] w-[18px]" />} />
        <StatCard label={t('Taux de présence')} value={`${Math.round(r.attendance.rate * 100)} %`} hint={t('{a} entrés sur {b}', { a: r.attendance.entered, b: r.attendance.tickets })} icon={<UserCheck className="h-[18px] w-[18px]" />} tone="green" />
        <StatCard label={t('Note moyenne')} value={r.community.rating ? `${r.community.rating} / 5` : '—'} hint={t('{n} avis', { n: r.community.ratings })} icon={<Star className="h-[18px] w-[18px]" />} tone="amber" />
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="p-6">
          <h2 className="mb-3 font-bold">{t('Ventes par type de billet')}</h2>
          <ul className="space-y-3">
            {r.sales.byType.map((x) => (
              <li key={x.id}>
                <div className="mb-1 flex justify-between text-sm"><span className="font-semibold">{x.name}</span><span className="text-ink-soft">{x.sold} / {x.quota} · {moneyRaw(x.sold * x.price, cur, lang)}</span></div>
                <ProgressBar value={x.quota ? x.sold / x.quota : 0} label={x.name} className="h-2" />
              </li>
            ))}
          </ul>
          <dl className="mt-4 grid grid-cols-2 gap-2 text-sm">
            <dt className="text-ink-soft">{t('Réductions accordées')}</dt><dd className="text-right font-semibold">{moneyRaw(r.sales.discounts, cur, lang)}</dd>
            <dt className="text-ink-soft">{t('Commandes remboursées')}</dt><dd className="text-right font-semibold">{r.sales.refundedOrders}</dd>
            <dt className="text-ink-soft">{t('Via code promo')}</dt><dd className="text-right font-semibold">{r.sales.viaPromo}</dd>
            <dt className="text-ink-soft">{t('Via ambassadeur')}</dt><dd className="text-right font-semibold">{r.sales.viaAmbassador}</dd>
          </dl>
        </Card>
        <Card className="p-6">
          <h2 className="mb-3 flex items-center gap-2 font-bold"><Users className="h-5 w-5" aria-hidden /> {t('Public')}</h2>
          <dl className="grid grid-cols-2 gap-2 text-sm">
            <dt className="text-ink-soft">{t('Acheteurs')}</dt><dd className="text-right font-semibold">{r.sales.buyers}</dd>
            <dt className="text-ink-soft">{t('Déjà venus chez vous')}</dt><dd className="text-right font-semibold">{r.sales.returningBuyers}</dd>
            <dt className="text-ink-soft">{t('Nouveaux acheteurs')}</dt><dd className="text-right font-semibold">{Math.max(0, r.sales.buyers - r.sales.returningBuyers)}</dd>
            <dt className="text-ink-soft">{t('Commentaires')}</dt><dd className="text-right font-semibold">{r.community.comments}</dd>
            <dt className="text-ink-soft">{t('Photos partagées')}</dt><dd className="text-right font-semibold">{r.community.photos}</dd>
            <dt className="text-ink-soft">{t('Vues de la page')}</dt><dd className="text-right font-semibold">{num(r.community.views, lang)}</dd>
          </dl>
        </Card>
      </div>

      <Card className="p-6">
        <h2 className="mb-1 font-bold">{t('Arrivées à l’entrée')}</h2>
        <p className="mb-3 text-sm text-ink-soft">
          {r.attendance.peakAt ? t('Pic d’arrivée vers {time} ({n} entrées en 30 minutes).', { time: time(r.attendance.peakAt, lang), n: r.attendance.peakCount }) : t('Aucune entrée enregistrée.')}
          {r.attendance.firstEntry && r.attendance.lastEntry && <> {t('Première entrée {a}, dernière {b}.', { a: time(r.attendance.firstEntry, lang), b: time(r.attendance.lastEntry, lang) })}</>}
        </p>
        {r.attendance.series.length > 0 && (
          <div className="flex h-28 items-end gap-1" role="img" aria-label={t('Entrées par tranche de 30 minutes')}>
            {r.attendance.series.map((b) => <div key={b.at} title={`${time(b.at, lang)} : ${b.n}`} className="min-w-[6px] flex-1 rounded-t bg-brand" style={{ height: `${Math.max(4, (b.n / maxBucket) * 100)}%` }} />)}
          </div>
        )}
        <p className="mt-3 text-xs text-ink-muted">{t('Absents : {a} · Entrées sans connexion : {b} · Doublons détectés : {c}', { a: r.attendance.noShow, b: r.attendance.offlineEntries, c: r.attendance.duplicates })}</p>
      </Card>

      {r.sales.daily.length > 0 && (
        <Card className="p-6">
          <h2 className="mb-3 font-bold">{t('Ventes par jour')}</h2>
          <div className="flex h-28 items-end gap-1" role="img" aria-label={t('Billets vendus par jour')}>
            {r.sales.daily.slice(-60).map((d) => <div key={d.date} title={`${d.date} : ${d.tickets}`} className="min-w-[6px] flex-1 rounded-t bg-emerald-500" style={{ height: `${Math.max(4, (d.tickets / maxDay) * 100)}%` }} />)}
          </div>
        </Card>
      )}
    </div>
  );
}
