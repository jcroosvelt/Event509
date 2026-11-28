import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { BadgeCheck } from 'lucide-react';
import { useApp } from '@/store/app';
import { claimLoyaltyGift, communityAvailable, getLoyalty, type Loyalty } from '@/services/community';
import { events } from '@/data/mock';
import { convert } from '@/lib/format';
import { dateLong } from '@/lib/format';
import { Button, Card, Modal, ProgressBar } from '@/components/ui';

/** Badge de fidélité « Fidèle » : 5 événements où l'on est entré, valable 3 mois, renouvelé à chaque nouvel événement (jamais à vie). */
export function LoyaltyCard() {
  const { t, lang, user } = useApp();
  const [l, setL] = useState<Loyalty | null>(null);
  const [pick, setPick] = useState(false);
  const [busy, setBusy] = useState('');
  const nav = useNavigate();
  const { toast } = useApp();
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
            <li>{t('Un billet offert par EVENT509 pour l’événement de votre choix (une fois tous les 3 mois, jusqu’à {n} HTG)', { n: l.gift.maxHTG })}</li>
            <li>{t('Publier des stories pour les événements où vous allez')}</li>
          </ul>
          {l.active && (l.gift.available
            ? <Button className="mt-3" onClick={() => setPick(true)}>{t('Choisir mon billet offert')}</Button>
            : l.gift.nextAt && <p className="mt-3 text-xs text-ink-muted">{t('Votre prochain billet offert : {date}', { date: dateLong(l.gift.nextAt, lang) })}</p>)}
        </div>
      </div>
      <Modal open={pick} onClose={() => setPick(false)} title={t('Choisir mon billet offert')} size="sm">
        <p className="mb-3 text-sm text-ink-soft">{t('Billets jusqu’à {n} HTG, sans place numérotée. EVENT509 paie la place à l’organisateur.', { n: l.gift.maxHTG })}</p>
        <ul className="max-h-80 space-y-2 overflow-y-auto">
          {events.filter((e) => e.status === 'published' && !e.seated && e.end >= new Date().toISOString().slice(0, 16)).flatMap((e) => e.tickets.filter((x) => x.sold < x.quota && convert(x.price, e.currency, 'HTG') <= l.gift.maxHTG).slice(0, 1).map((x) => ({ e, x }))).slice(0, 30).map(({ e, x }) => (
            <li key={`${e.id}-${x.id}`}>
              <button type="button" disabled={!!busy} className="flex w-full items-center justify-between gap-3 rounded-2xl border border-line p-3 text-left text-sm hover:bg-canvas" onClick={async () => {
                setBusy(e.id);
                try { await claimLoyaltyGift(e.id, x.id); toast(t('Billet offert ajouté à vos billets')); setPick(false); nav('/billets'); } catch (err) { toast(err instanceof Error ? err.message : t('Action impossible. Réessayez.'), 'error'); } finally { setBusy(''); }
              }}><span className="min-w-0 truncate font-semibold">{e.title}</span><span className="shrink-0 text-xs text-ink-muted">{x.name}</span></button>
            </li>
          ))}
        </ul>
      </Modal>
    </Card>
  );
}
