import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { BellRing, CloudOff, Plus, Share, Ticket } from 'lucide-react';
import { useApp } from '@/store/app';
import { iosPromptAllowed, isIosBrowser, rememberIosLater } from '@/lib/appRelease';
import { Button, Modal } from '@/components/ui';

/** Étapes pour ajouter EVENT509 à l'écran d'accueil de l'iPhone (Safari n'a pas de bouton d'installation automatique). */
export function IosInstallGuide() {
  const { t } = useApp();
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <img src="/icon-192.png" alt="" width={56} height={56} className="h-14 w-14 shrink-0 rounded-2xl" />
        <div><p className="font-extrabold">EVENT509 {t('sur iPhone')}</p><p className="text-sm text-ink-soft">{t('Gratuit, sans l’App Store : une icône sur votre écran d’accueil.')}</p></div>
      </div>
      <ul className="grid gap-2 text-sm sm:grid-cols-2">
        {[[Ticket, t('Vos billets à portée de main')], [CloudOff, t('Billets visibles sans connexion')], [BellRing, t('Notifications (iOS 16.4 ou plus)')]].map(([Icon, label], i) => {
          const I = Icon as typeof Ticket;
          return <li key={i} className="flex items-center gap-2 rounded-2xl bg-canvas px-3 py-2.5"><I className="h-4 w-4 shrink-0 text-brand-ink" aria-hidden /> <span>{label as string}</span></li>;
        })}
      </ul>
      <ol className="space-y-3 text-sm">
        <li className="flex gap-3"><span aria-hidden className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-contrast text-xs font-bold text-on-contrast">1</span><span className="pt-0.5">{t('Ouvrez ce site dans Safari (pas dans un autre navigateur).')}</span></li>
        <li className="flex gap-3"><span aria-hidden className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-contrast text-xs font-bold text-on-contrast">2</span><span className="pt-0.5">{t('Touchez le bouton Partager')} <Share className="inline h-4 w-4 align-text-bottom" aria-hidden /> {t('en bas de l’écran.')}</span></li>
        <li className="flex gap-3"><span aria-hidden className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-contrast text-xs font-bold text-on-contrast">3</span><span className="pt-0.5">{t('Choisissez « Sur l’écran d’accueil »')} <Plus className="inline h-4 w-4 align-text-bottom" aria-hidden />, {t('puis « Ajouter ».')}</span></li>
        <li className="flex gap-3"><span aria-hidden className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-contrast text-xs font-bold text-on-contrast">4</span><span className="pt-0.5">{t('Ouvrez EVENT509 depuis l’icône : l’application s’affiche en plein écran. Pour les notifications, autorisez-les depuis l’application ouverte.')}</span></li>
      </ol>
    </div>
  );
}

/** Invitation (une fois par semaine au plus) à ajouter EVENT509 à l'écran d'accueil, sur iPhone et iPad dans Safari. */
export function IosInstallPopup() {
  const { t } = useApp();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const quiet = /^\/(e\/[^/]+\/achat|direct|commande|retour-paiement|connexion|inscription|organisateur|admin)/.test(pathname);
  useEffect(() => {
    if (quiet || !isIosBrowser() || !iosPromptAllowed()) return;
    const id = window.setTimeout(() => setOpen(true), 2500);
    return () => window.clearTimeout(id);
  }, [quiet]);
  if (!open) return null;
  const later = () => { rememberIosLater(); setOpen(false); };
  return (
    <Modal open onClose={later} size="sm" title={t('Ajouter EVENT509 à l’écran d’accueil')} footer={<Button className="flex-1" variant="ghost" onClick={later}>{t('Plus tard')}</Button>}>
      <IosInstallGuide />
    </Modal>
  );
}
