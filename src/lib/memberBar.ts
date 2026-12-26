import { Compass, Heart, Home, Newspaper, Ticket, User } from 'lucide-react';
import type { BarItem } from '@/components/FloatingBar';
import type { AppUser } from '@/types';

/**
 * LA barre du bas du site et de l'espace « Mon espace » : une seule définition, la même sur toutes les pages
 * (accueil, explorer, fil, billets, favoris, compte…). Billets et Favoris existent sous deux adresses
 * (/billets et /compte/billets…) : les deux allument le même onglet, pour que la barre ne change jamais.
 * Visiteur : seulement Accueil et Explorer (le reste est réservé aux comptes connectés).
 */
export function memberBar(user: AppUser | null | undefined, t: (fr: string) => string): { items: BarItem[]; center?: BarItem } {
  const items: BarItem[] = [
    { to: '/', icon: Home, label: t('Accueil'), end: true },
    ...(user ? [{ to: '/fil', icon: Newspaper, label: t('Fil') }] : []),
    { to: '/explorer', icon: Compass, label: t('Explorer') },
    ...(user
      ? [
          { to: '/favoris', icon: Heart, label: t('Favoris'), also: ['/compte/favoris'] },
          // La même page que « Profil » dans le menu du compte (le tableau de bord allume aussi cet onglet)
          { to: '/compte/profil', icon: User, label: t('Profil'), also: ['/compte'] },
        ]
      : []),
  ];
  const center: BarItem | undefined = user ? { to: '/billets', icon: Ticket, label: t('Billets'), also: ['/compte/billets'] } : undefined;
  return { items, center };
}
