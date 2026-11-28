import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Gift, UserPlus } from 'lucide-react';
import { useApp } from '@/store/app';
import { acceptInvite, DEMO, inviteTicket, peekInvite, type InvitePreview } from '@/services/api';
import { Button, Card } from '@/components/ui';
import { dateLong } from '@/lib/format';

/** Offre un billet à un ami : crée un lien (valable 7 jours, un seul usage), puis le partage ou le copie. */
export function InviteFriend({ ticketId, eventTitle, label, variant = 'ghost' }: { ticketId: string; eventTitle: string; label?: string; variant?: 'ghost' | 'outline' | 'soft' }) {
  const { t, toast, user } = useApp();
  const [busy, setBusy] = useState(false);
  if (DEMO || !user) return null;
  const go = async () => {
    setBusy(true);
    try {
      const r = await inviteTicket(ticketId);
      const url = `${window.location.origin}${r.url}`;
      const text = t('Je t’offre un billet pour {event} !', { event: eventTitle });
      if (typeof navigator.share === 'function') {
        try { await navigator.share({ title: eventTitle, text, url }); return; } catch { /* partage annulé : on copie le lien */ }
      }
      await navigator.clipboard.writeText(`${text} ${url}`);
      toast(t('Lien copié : envoie-le à ton ami (valable {n} jours)', { n: r.expiresInDays }));
    } catch (e) {
      toast(e instanceof Error ? e.message : t('Action impossible. Réessayez.'), 'error');
    } finally {
      setBusy(false);
    }
  };
  return <Button variant={variant} loading={busy} onClick={() => void go()}><UserPlus className="h-4 w-4" aria-hidden /> {label ?? t('Inviter un ami')}</Button>;
}

/** Bandeau d'accueil de l'ami invité (page de l'événement ouverte avec ?invite=…) : il récupère son billet en un geste. */
export function InviteBanner() {
  const { t, toast, user, lang } = useApp();
  const [params, setParams] = useSearchParams();
  const token = params.get('invite') ?? '';
  const [info, setInfo] = useState<InvitePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const nav = useNavigate();
  useEffect(() => {
    if (!token || DEMO) return;
    peekInvite(token).then(setInfo).catch(() => setInfo({ valid: false }));
  }, [token]);
  if (!token || DEMO || !info) return null;
  if (!info.valid) {
    return <Card className="border-amber-200 bg-amber-50 text-sm text-amber-900" role="status">{t('Cette invitation n’est plus valable.')}</Card>;
  }
  const accept = async () => {
    setBusy(true);
    try {
      await acceptInvite(token);
      toast(t('C’est fait : le billet est dans ton compte'));
      const next = new URLSearchParams(params);
      next.delete('invite');
      setParams(next, { replace: true });
      nav('/billets');
    } catch (e) {
      toast(e instanceof Error ? e.message : t('Action impossible. Réessayez.'), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="flex flex-wrap items-center gap-4 border-brand/30 bg-brand-50" role="status">
      <span className="grid h-11 w-11 place-items-center rounded-full bg-brand-grad text-white"><Gift className="h-5 w-5" aria-hidden /></span>
      <div className="min-w-0 flex-1">
        <p className="font-bold">{t('{name} t’offre un billet « {ticket} »', { name: info.inviter ?? '', ticket: info.ticketName ?? '' })}</p>
        <p className="text-sm text-ink-soft">{info.event ? `${info.event.title} · ${dateLong(info.event.start, lang)}` : ''}</p>
      </div>
      {user
        ? <Button loading={busy} onClick={() => void accept()}>{t('Récupérer mon billet')}</Button>
        : <Link to={`/connexion?next=${encodeURIComponent(`${window.location.pathname}?invite=${token}`)}`}><Button>{t('Se connecter pour le récupérer')}</Button></Link>}
    </Card>
  );
}
