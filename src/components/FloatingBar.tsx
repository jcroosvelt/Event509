import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { User, type LucideIcon } from 'lucide-react';
import { Avatar } from '@/components/ui';
import { useApp } from '@/store/app';
import { cx } from '@/lib/format';

/** `also` : autres adresses qui allument le même onglet (ex. /compte/billets pour l'onglet Billets, qui mène à /billets). */
export interface BarItem { to: string; icon: LucideIcon; label: string; end?: boolean; also?: string[] }

/** Longueur de l'adresse qui correspond à la page ouverte (0 = l'onglet n'est pas concerné) : le plus précis l'emporte. */
const matchLen = (path: string, i: BarItem) => {
  const hit = (to: string) => (to === '/' || i.end ? path === to || path === `${to}/` : path === to || path.startsWith(`${to}/`));
  return [i.to, ...(i.also ?? [])].reduce((best, to) => (hit(to) ? Math.max(best, to.length) : best), 0);
};

/** Ressort : léger dépassement puis retour, comme sur la vidéo de référence. */
const SPRING = 'cubic-bezier(.34,1.45,.5,1)';
const MS = 520;
const FADE = 'transition-[opacity,transform,filter] duration-300 ease-out motion-reduce:transition-none';

/**
 * Barre de navigation flottante (mobile) : pilule d'onglets (icône + libellé, l'onglet actif dans une pastille).
 * Toucher l'onglet actif la replie en « bouton rond de l'onglet · pilule du contexte · avatar avec point de statut » ;
 * toucher le bouton rond la redéploie. L'avatar (toucher ou appui long) fait surgir un menu de pastilles de couleur.
 * Les formes se transforment les unes dans les autres (largeurs en ressort) avec fondu et flou.
 */
export function FloatingBar({ items, label, title, subtitle, onProfile }: { items: BarItem[]; label: string; title: string; subtitle?: string; onProfile?: () => void }) {
  const { user, t } = useApp();
  const { pathname } = useLocation();
  const [compact, setCompact] = useState(false);
  const [menu, setMenu] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const press = useRef<number>();
  const active = [...items].map((i) => ({ i, n: matchLen(pathname, i) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n)[0]?.i;
  const ActiveIcon = active?.icon ?? items[0]?.icon ?? User;
  // Avec 5 onglets ou plus, la mini-pilule du contexte laisse sa place aux onglets
  const mini = items.length <= 4;

  // Nouvelle page : la barre se redéploie et le menu se ferme
  useEffect(() => { setCompact(false); setMenu(false); }, [pathname]);
  useEffect(() => () => window.clearTimeout(press.current), []);
  useEffect(() => {
    if (!menu) return;
    const down = (e: PointerEvent) => { if (box.current && !box.current.contains(e.target as Node)) setMenu(false); };
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(false);
    document.addEventListener('pointerdown', down);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', down); document.removeEventListener('keydown', key); };
  }, [menu]);

  const hidden = 'pointer-events-none scale-90 opacity-0 blur-[4px]';
  const shown = 'scale-100 opacity-100 blur-0';
  const cell = 'relative min-w-0 overflow-hidden rounded-full bg-surface/90 shadow-[0_14px_36px_-12px_rgba(8,8,8,0.45)] ring-1 ring-line backdrop-blur-xl';
  // Barre dépliée à 5 onglets ou plus : la colonne du milieu est vide, on ne garde qu'un seul espace (avant l'avatar) pour que les libellés ne soient pas tronqués
  const tight = !compact && !mini;
  const grid: CSSProperties = {
    gridTemplateColumns: compact ? '60px minmax(0,1fr) 60px' : `minmax(0,1fr) ${mini ? 48 : 0}px 60px`,
    columnGap: tight ? 0 : 8,
    transition: `grid-template-columns ${MS}ms ${SPRING}, column-gap ${MS}ms ${SPRING}`,
  };
  const avatarGap: CSSProperties = { marginLeft: tight ? 8 : 0, transition: `margin-left ${MS}ms ${SPRING}` };

  const onTab = (e: React.MouseEvent, i: BarItem) => {
    // Replier seulement quand on est déjà sur la page de l'onglet : depuis une page voisine, le toucher doit y mener
    if (pathname === i.to) { e.preventDefault(); setMenu(false); setCompact(true); }
  };

  return (
    <nav aria-label={label} className="fixed inset-x-3 z-30 lg:hidden" style={{ bottom: 'max(env(safe-area-inset-bottom), 12px)' }}>
      <div ref={box} className="relative mx-auto max-w-md">
        <div className="grid h-[60px]" style={grid}>
          {/* Cellule 1 : pilule d'onglets ⇄ bouton rond de l'onglet actif */}
          <div className={cell}>
            <div className={cx('absolute inset-0 flex items-center px-1.5', FADE, compact ? hidden : shown)} aria-hidden={compact}>
              {items.map((i) => {
                const on = active?.to === i.to;
                return (
                  <Link
                    key={i.to}
                    to={i.to}
                    tabIndex={compact ? -1 : 0}
                    aria-current={on ? 'page' : undefined}
                    onClick={(e) => onTab(e, i)}
                    className={cx('flex h-[48px] min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-full text-[10px] font-semibold leading-none transition-colors duration-300', on ? 'bg-brand-100 text-brand-ink' : 'text-ink-muted')}
                  >
                    <i.icon className={cx('h-[20px] w-[20px] transition-transform duration-300', on && 'scale-110')} aria-hidden />
                    <span className="max-w-full truncate whitespace-nowrap">{i.label}</span>
                  </Link>
                );
              })}
            </div>
            <button
              type="button"
              tabIndex={compact ? 0 : -1}
              aria-hidden={!compact}
              aria-label={t('Afficher les onglets')}
              onClick={() => { setMenu(false); setCompact(false); }}
              className={cx('absolute inset-0 grid place-items-center text-brand-ink active:scale-90', FADE, compact ? shown : hidden)}
            >
              <span className="grid h-[44px] w-[44px] place-items-center rounded-full bg-brand-100"><ActiveIcon className="h-[22px] w-[22px]" aria-hidden /></span>
            </button>
          </div>

          {/* Cellule 2 : mini-pastille de la marque ⇄ pilule du contexte */}
          <Link
            to={items[0]?.to ?? '/'}
            tabIndex={compact || mini ? 0 : -1}
            aria-hidden={!compact && !mini}
            aria-label={title}
            className={cx(cell, 'flex items-center gap-2.5 px-[7px] transition-opacity duration-300 active:scale-[.98]', !compact && !mini && 'pointer-events-none opacity-0')}
          >
            <span className="grid h-[44px] w-[44px] shrink-0 place-items-center rounded-full bg-canvas">
              <img src="/logo-mark.png" alt="" width={20} height={24} className="h-6 w-auto dark:brightness-[1.8] dark:contrast-75" />
            </span>
            <span className={cx('min-w-0 whitespace-nowrap leading-tight', FADE, compact ? shown : hidden)}>
              <span className="block truncate text-sm font-extrabold">{title}</span>
              <span className="block truncate text-xs text-ink-muted">{subtitle ?? active?.label}</span>
            </span>
          </Link>

          {/* Cellule 3 : avatar avec point de statut ; toucher ou appui long = menu */}
          {user ? (
            <button
              type="button"
              aria-label={t('Menu du compte')}
              aria-haspopup="dialog"
              onClick={() => onProfile?.()}
              style={avatarGap}
              className={cx(cell, 'grid place-items-center transition active:scale-90')}
            >
              <Avatar name={user.name} src={user.avatarUrl} size={46} />
              <span aria-hidden className="absolute bottom-[7px] right-[7px] h-3.5 w-3.5 rounded-full bg-emerald-500 ring-2 ring-surface" />
            </button>
          ) : (
            <Link to="/connexion" aria-label={t('Se connecter')} style={avatarGap} className={cx(cell, 'grid place-items-center text-ink transition active:scale-90')}>
              <span className="grid h-[46px] w-[46px] place-items-center rounded-full bg-canvas"><User className="h-[22px] w-[22px]" aria-hidden /></span>
            </Link>
          )}
        </div>
      </div>
    </nav>
  );
}
