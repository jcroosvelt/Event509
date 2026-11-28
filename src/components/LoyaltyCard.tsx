import { useEffect, useState } from 'react';
import { BadgeCheck } from 'lucide-react';
import { useApp } from '@/store/app';
import { communityAvailable, getLoyalty, type Loyalty } from '@/services/community';
import { dateLong } from '@/lib/format';
import { Card, ProgressBar } from '@/components/ui';

/** Badge de fidélité « Fidèle » : 5 événements où l'on est entré, valable 3 mois, renouvelé à chaque nouvel événement (jamais à vie). */
export function LoyaltyCard() {
  const { t, lang, user } = useApp();
  const [l, setL] = useState<Loyalty | null>(null);
  useEffect(() => { if (communityAvailable && user) getLoyalty().then(setL).catch(() => {}); }, [user]);
  if (!l) return null;
  return (
    <Card className={l.active ? 'border-amber-300 bg-amber-50' : ''}>
      <div className="flex items-start gap-4">
        <span aria-hidden className={`grid h-12 w-12 shrink-0 place-items-center rounded-full ${l.active ? 'bg-amber-400 text-white' : 'bg-canvas text-ink-muted'}`}><BadgeCheck className="h-6 w-6" /></span>
        <div className="min-w-0 flex-1">
          <h2 className="font-extrabold">{l.active ? t('Vous êtes Fidèle') : t('Devenez Fidèle')}</h2>
          {l.active ? (
            <p className="text-sm text-ink-soft">{t('Badge valable jusqu’au {date} ({n} jours). Venez à un autre événement pour le renouveler 3 mois de plus.', { date: dateLong(l.until!, lang), n: l.daysLeft ?? 0 })}</p>
          ) : (
            <p className="text-sm text-ink-soft">{l.count >= l.needed ? t('Votre badge a pris fin : venez à un événement pour le retrouver.') : t('Venez à {n} événements (billet scanné à l’entrée) sur 12 mois : encore {r}.', { n: l.needed, r: l.remaining })}</p>
          )}
          <ProgressBar value={Math.min(1, l.count / l.needed)} className="mt-2 h-2" label={t('{c} sur {n} événements', { c: Math.min(l.count, l.needed), n: l.needed })} />
          <ul className="mt-3 list-disc space-y-0.5 pl-5 text-xs text-ink-soft">
            <li>{t('Badge « Fidèle » sur votre profil')}</li>
            <li>{t('Priorité sur les listes d’attente : vous êtes prévenu avant les autres')}</li>
            <li>{t('Rappel 7 jours avant la fin du badge')}</li>
          </ul>
        </div>
      </div>
    </Card>
  );
}
