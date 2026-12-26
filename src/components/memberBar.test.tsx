import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

vi.mock('@/store/app', () => ({ useApp: vi.fn() }));

import { useApp } from '@/store/app';
import { FloatingBar } from './FloatingBar';
import { memberBar } from '@/lib/memberBar';

const t = (x: string) => x;
const user = { id: 'u1', name: 'Joseph', role: 'participant' } as never;

/** Rend la barre du bas du site à une adresse donnée et renvoie les onglets (libellés) et celui qui est allumé. */
function barAt(path: string) {
  vi.mocked(useApp).mockReturnValue({ t, user } as never);
  const b = memberBar(user, t);
  const all = b.center ? [...b.items.slice(0, Math.ceil(b.items.length / 2)), b.center, ...b.items.slice(Math.ceil(b.items.length / 2))] : b.items;
  const { container, unmount } = render(<MemoryRouter initialEntries={[path]}><FloatingBar items={all} label="nav" title="EVENT509" /></MemoryRouter>);
  // Onglets seulement : le lien du titre (cellule du milieu) porte un aria-label, pas les onglets
  const labels = [...container.querySelectorAll('a:not([aria-label])')].map((a) => a.textContent);
  const current = container.querySelector('a[aria-current="page"]')?.textContent ?? null;
  unmount();
  return { labels: [...new Set(labels)], current };
}

describe('barre du bas : la même partout', () => {
  const pages: [string, string | null][] = [
    ['/', 'Accueil'],
    ['/fil', 'Fil'],
    ['/explorer', 'Explorer'],
    ['/e/un-evenement', null],
    ['/billets', 'Billets'],
    ['/billets/t1', 'Billets'],
    ['/compte/billets', 'Billets'],
    ['/favoris', 'Favoris'],
    ['/compte/favoris', 'Favoris'],
    ['/compte', 'Profil'],
    ['/compte/achats', 'Profil'],
    ['/compte/profil', 'Profil'],
    ['/compte/parametres', 'Profil'],
  ];
  const reference = barAt('/').labels;

  it('six onglets dans le même ordre : Accueil, Fil, Explorer, Billets, Favoris, Profil', () => {
    expect(reference).toEqual(['Accueil', 'Fil', 'Explorer', 'Billets', 'Favoris', 'Profil']);
  });
  it.each(pages)('%s : mêmes onglets, onglet allumé = %s', (path, current) => {
    const b = barAt(path);
    expect(b.labels).toEqual(reference);
    expect(b.current).toBe(current);
  });
  it('« Profil » de la barre mène à la même page que « Profil » du menu', () => {
    expect(memberBar(user, t).items.find((i) => i.label === 'Profil')!.to).toBe('/compte/profil');
  });
  it('visiteur : seulement Accueil et Explorer', () => {
    const b = memberBar(null, t);
    expect(b.items.map((i) => i.label)).toEqual(['Accueil', 'Explorer']);
    expect(b.center).toBeUndefined();
  });
});
