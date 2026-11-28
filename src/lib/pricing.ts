/**
 * Tarifs dégressifs (« Early bird ») : un type de billet peut avoir des paliers de prix successifs.
 * Un palier est actif tant que sa date limite n'est pas passée ET que le nombre total de billets vendus de ce type est inférieur à sa limite ;
 * le premier palier actif donne le prix ; quand tous sont terminés, le prix normal du billet s'applique.
 * Le serveur recalcule toujours le prix à l'achat avec ces mêmes règles : l'écran n'est qu'un affichage.
 */
import type { EventItem, PriceTier, TicketType } from '../types.js';

export const MAX_TIERS = 5;

export interface ActiveTier { tier: PriceTier | null; price: number; /** billets restants à ce prix (palier limité en nombre) */ left?: number }

type Priced = Pick<TicketType, 'price' | 'sold'> & { tiers?: PriceTier[] };

const stillOpen = (t: PriceTier, sold: number, now: number) => (!t.until || now < new Date(t.until).getTime()) && (t.upTo === undefined || sold < t.upTo);

/** Palier actif d'un type de billet (prix en vigueur, billets restants à ce prix). */
export function activeTier(tt: Priced, now = Date.now()): ActiveTier {
  for (const t of tt.tiers ?? []) {
    if (stillOpen(t, tt.sold, now)) return { tier: t, price: t.price, left: t.upTo === undefined ? undefined : Math.max(0, t.upTo - tt.sold) };
  }
  return { tier: null, price: tt.price };
}

/** Copie de l'événement dont les billets portent le prix en vigueur (`price`), avec le prix normal (`regularPrice`) et les infos du palier. */
export function withTierPrices<T extends Pick<EventItem, 'tickets'>>(ev: T, now = Date.now()): T {
  return {
    ...ev,
    tickets: ev.tickets.map((t) => {
      const a = activeTier(t, now);
      return a.tier ? { ...t, price: a.price, regularPrice: t.price, tierLeft: a.left, tierUntil: a.tier.until } : t;
    }),
  };
}

/** Contrôle des paliers reçus d'un formulaire : liste propre, ou message d'erreur. */
export function cleanTiers(raw: unknown, quota: number): { tiers?: PriceTier[]; error?: string } {
  if (raw === undefined || raw === null) return {};
  if (!Array.isArray(raw)) return { error: 'Paliers de prix invalides' };
  if (raw.length > MAX_TIERS) return { error: `${MAX_TIERS} paliers de prix au plus par billet` };
  const out: PriceTier[] = [];
  for (const x of raw as Record<string, unknown>[]) {
    if (typeof x !== 'object' || x === null) return { error: 'Palier de prix invalide' };
    const price = Number(x.price);
    if (!Number.isFinite(price) || price < 0 || price > 100_000_000) return { error: 'Prix de palier invalide (nombre positif ou nul)' };
    const until = typeof x.until === 'string' && x.until ? x.until : undefined;
    if (until && Number.isNaN(Date.parse(until))) return { error: 'Date de fin de palier invalide' };
    const upTo = x.upTo === undefined || x.upTo === null || x.upTo === '' ? undefined : Number(x.upTo);
    if (upTo !== undefined && (!Number.isInteger(upTo) || upTo < 1 || upTo > Math.max(quota, 1))) return { error: 'Limite de billets du palier invalide (de 1 au quota)' };
    if (!until && upTo === undefined) return { error: 'Un palier se termine à une date ou après un nombre de billets vendus' };
    const id = typeof x.id === 'string' && /^[\w-]{1,40}$/.test(x.id) ? x.id : `p${out.length + 1}`;
    out.push({ id, price: Math.round(price * 100) / 100, ...(until ? { until } : {}), ...(upTo !== undefined ? { upTo } : {}) });
  }
  return { tiers: out.length ? out : undefined };
}
