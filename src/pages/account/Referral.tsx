import { moneyRaw } from '@/lib/format';
import { Gift } from 'lucide-react';
import { useTitle } from '@/lib/hooks';
import { useApp } from '@/store/app';
import { PageHeader } from '@/components/ui';
import { ReferralCard } from '@/components/ReferralCard';

/** Page « Parrainage » du menu : lien à envoyer, progression des invités qui ont payé, crédit gagné. */
export default function Referral() {
  const { t , lang } = useApp();
  useTitle(t('Parrainage'));
  return (
    <div className="mx-auto max-w-2xl space-y-6 px-4 pb-28 pt-6 sm:px-6 lg:pt-10">
      <PageHeader title={t('Parrainage')} subtitle={t('Invitez vos amis : vous gagnez du crédit pour vos billets quand ils achètent.')} />
      <ReferralCard />
      <section className="rounded-3xl bg-surface p-5 shadow-card ring-1 ring-line" aria-labelledby="h-ref-rules">
        <h2 id="h-ref-rules" className="mb-2 flex items-center gap-2 font-bold"><Gift className="h-5 w-5 text-brand-ink" aria-hidden /> {t('Comment ça marche')}</h2>
        <ol className="list-decimal space-y-1.5 pl-5 text-sm text-ink-soft">
          <li>{t('Envoyez votre lien personnel : il ouvre l’application si votre ami l’a déjà, sinon le site.')}</li>
          <li>{t('Votre ami crée son compte avec ce lien (compte tout neuf, jamais venu à un événement).')}</li>
          <li>{t('Il compte quand il a payé un billet d’au moins {n}, et que la période de remboursement de ce billet est terminée. Les événements gratuits ne comptent pas.', { n: moneyRaw(500, 'HTG', lang) })}</li>
          <li>{t('3 amis qui ont payé : {a} de crédit. 10 amis : {b} au total.', { a: moneyRaw(1000, 'HTG', lang), b: moneyRaw(5000, 'HTG', lang) })}</li>
          <li>{t('Le crédit se dépense au paiement d’un billet (case « Utiliser mon crédit »).')}</li>
        </ol>
      </section>
    </div>
  );
}
