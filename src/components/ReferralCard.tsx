import { useEffect, useState } from 'react';
import { Gift, Share2 } from 'lucide-react';
import { useApp } from '@/store/app';
import { claimReferral, communityAvailable, getReferral, type ReferralState } from '@/services/community';
import { Button, Card } from '@/components/ui';

const KEY = 'e509.parrain';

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
  const { t, toast, user } = useApp();
  const [s, setS] = useState<ReferralState | null>(null);
  useEffect(() => { if (communityAvailable && user) getReferral().then(setS).catch(() => {}); }, [user]);
  if (!s) return null;
  const link = `${window.location.origin}/?parrain=${s.code}`;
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
          <p className="text-sm text-ink-soft">{t('Quand votre ami entre à son premier événement (billet scanné), vous gagnez tous les deux 1 événement bonus pour le badge Fidèle.')}</p>
          <p className="mt-2 text-sm">{t('Votre code')} : <b className="font-mono tracking-wider">{s.code}</b> · {t('{a} invité(s), {b} récompensé(s)', { a: s.invited, b: s.rewarded })}</p>
          <Button className="mt-3" variant="outline" onClick={() => void share()}><Share2 className="h-4 w-4" aria-hidden /> {t('Envoyer mon lien')}</Button>
        </div>
      </div>
    </Card>
  );
}
