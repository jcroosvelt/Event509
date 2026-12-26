import { moneyRaw } from '@/lib/format';
import { useEffect, useState } from 'react';
import { Navigate, useParams } from 'react-router-dom';
import { Gift, Share2 } from 'lucide-react';
import { useApp } from '@/store/app';
import { claimReferral, communityAvailable, getReferral, type ReferralState } from '@/services/community';
import { Button, Card, ProgressBar } from '@/components/ui';

const KEY = 'e509.parrain';

/** Lien de parrainage /p/CODE : garde le code, puis ouvre le site (l'application s'ouvre d'elle-même à la place si elle est installée). */
export function ReferralLanding() {
  const { code = '' } = useParams();
  try { if (/^[A-Za-z0-9]{4,12}$/.test(code)) localStorage.setItem(KEY, code.toUpperCase()); } catch { /* stockage indisponible */ }
  return <Navigate to="/" replace />;
}

/** Garde le code de parrainage du lien (?parrain=CODE) et le rattache au compte dès qu'il est connecté (une seule fois). */
export function ReferralCatcher() {
  const { user } = useApp();
  useEffect(() => {
    try {
      const p = new URLSearchParams(window.location.search).get('parrain');
      if (p && /^[A-Za-z0-9]{4,12}$/.test(p)) localStorage.setItem(KEY, p.toUpperCase());
    } catch { /* stockage indisponible */ }
  }, []);
  useEffect(() => {
    if (!user || !communityAvailable) return;
    let code: string | null = null;
    try { code = localStorage.getItem(KEY); } catch { /* ignoré */ }
    if (!code) return;
    // Quelle que soit la réponse (code inconnu, déjà parrainé, compte trop ancien), on n'insiste pas
    claimReferral(code).catch(() => {}).finally(() => { try { localStorage.removeItem(KEY); } catch { /* ignoré */ } });
  }, [user]);
  return null;
}

/** Parrainage récompensé : un lien à envoyer ; quand l'ami entre à son premier événement, vous gagnez tous les deux 1 événement bonus pour le badge Fidèle. */
export function ReferralCard() {
  const { t, toast, user, lang } = useApp();
  const [s, setS] = useState<ReferralState | null>(null);
  useEffect(() => { if (communityAvailable && user) getReferral().then(setS).catch(() => {}); }, [user]);
  if (!s) return null;
  const link = `${window.location.origin}/p/${s.code}`;
  const share = async () => {
    const text = t('Rejoins-moi sur EVENT509 : billets et événements en Haïti.');
    if (typeof navigator.share === 'function') { try { await navigator.share({ title: 'EVENT509', text, url: link }); return; } catch { /* annulé : on copie */ } }
    try { await navigator.clipboard.writeText(`${text} ${link}`); toast(t('Lien copié')); } catch { toast(link); }
  };
  return (
    <Card>
      <div className="flex items-start gap-4">
        <span aria-hidden className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-brand-50 text-brand-ink"><Gift className="h-6 w-6" /></span>
        <div className="min-w-0 flex-1">
          <h2 className="font-extrabold">{t('Parrainez un ami')}</h2>
          <p className="text-sm text-ink-soft">{t('Envoyez votre lien : il ouvre l’application si votre ami l’a déjà, sinon le site. Quand 3 amis ont payé un billet, vous recevez {a} de crédit ; à 10 amis, {b} au total. Les événements gratuits ne comptent pas.', { a: moneyRaw(1000, 'HTG', lang), b: moneyRaw(5000, 'HTG', lang) })}</p>
          <p className="mt-2 text-sm font-semibold">{t('{a} invité(s), dont {b} ont payé · Crédit disponible : {c}', { a: s.invited, b: s.paid, c: moneyRaw(s.credit, 'HTG', lang) })}</p>
          <ul className="mt-3 space-y-2">
            {s.tiers.map((x) => (
              <li key={x.n}>
                <div className="mb-1 flex justify-between text-xs text-ink-soft"><span>{t('{n} amis qui ont payé', { n: x.n })}</span><span className="font-semibold">{moneyRaw(x.total, 'HTG', lang)} {s.paid >= x.n ? '✓' : ''}</span></div>
                <ProgressBar value={Math.min(1, s.paid / x.n)} className="h-2" label={t('{c} sur {n} amis', { c: Math.min(s.paid, x.n), n: x.n })} />
              </li>
            ))}
          </ul>
          <Button className="mt-3" variant="outline" onClick={() => void share()}><Share2 className="h-4 w-4" aria-hidden /> {t('Envoyer mon lien')}</Button>
        </div>
      </div>
    </Card>
  );
}
