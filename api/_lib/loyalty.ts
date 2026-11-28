import { randomBytes } from 'node:crypto';
import { all, one, tx } from './db.js';
import { newId } from './auth.js';
import { notifyUsers } from './push.js';

/**
 * Badge de fidélité « Fidèle » : 5 événements différents où la personne est réellement entrée (billet scanné) sur les 12 derniers mois.
 * Il dure 3 mois à partir de la dernière entrée et se renouvelle à chaque nouvel événement : jamais à vie.
 * Avantages : badge visible sur le profil, priorité dans les listes d'attente, rappel avant la fin du badge.
 * Parrainage : quand la personne parrainée entre à son premier événement, les deux gagnent 1 événement bonus pour ce badge.
 */
export const LOYAL_NEEDED = 5;
export const LOYAL_WINDOW_MONTHS = 12;
export const LOYAL_VALID_MONTHS = 3;

/** Événements « comptés » : entrées réelles (billet scanné) et bonus de parrainage. Colonnes : user_id, event_id, at. */
const COUNTED = `(select o.user_id, t.event_id, t.checked_in_at as at
      from tickets t join orders o on o.id = t.order_id
     where t.status = 'used' and t.checked_in_at is not null and o.user_id is not null
   union all
   select user_id, 'bonus:' || id, created_at as at from referral_bonus) c`;
const PER_USER = `select c.user_id, count(distinct c.event_id) as n, max(c.at) as last from ${COUNTED}
     where c.at > now() - interval '${LOYAL_WINDOW_MONTHS} months' group by c.user_id`;

/** Personnes ayant le badge en ce moment (sous-requête SQL : colonne user_id). */
export const LOYAL_USERS_SQL = `select user_id from (${PER_USER}) l where l.n >= ${LOYAL_NEEDED} and l.last + interval '${LOYAL_VALID_MONTHS} months' > now()`;

/** Billet offert : un par période de 3 mois de badge, jusqu'à ce prix (en gourdes). Le coût est payé par l'administration EVENT509. */
export const LOYAL_GIFT_MAX_HTG = 2500;
export const LOYAL_GIFT_MONTHS = 3;

export interface Loyalty { gift: { available: boolean; maxHTG: number; nextAt: string | null }; needed: number; count: number; active: boolean; until: string | null; daysLeft: number | null; remaining: number; bonus: number }

/** État du badge d'une personne : progression, validité, jours restants. */
export async function loyaltyOf(userId: string): Promise<Loyalty> {
  const r = await one<{ n: string; last: Date | null; bonus: string }>(
    `select count(distinct c.event_id) as n, max(c.at) as last, count(distinct c.event_id) filter (where c.event_id like 'bonus:%') as bonus
       from ${COUNTED} where c.user_id = $1 and c.at > now() - interval '${LOYAL_WINDOW_MONTHS} months'`, [userId]);
  const count = Number(r?.n ?? 0);
  let until: Date | null = null;
  if (r?.last) {
    until = new Date(r.last);
    until.setMonth(until.getMonth() + LOYAL_VALID_MONTHS);
  }
  const active = count >= LOYAL_NEEDED && !!until && until.getTime() > Date.now();
  const last = await one<{ at: Date }>(`select created_at as at from loyalty_gifts where user_id = $1 order by created_at desc limit 1`, [userId]);
  let nextAt: Date | null = null;
  if (last) {
    nextAt = new Date(last.at);
    nextAt.setMonth(nextAt.getMonth() + LOYAL_GIFT_MONTHS);
  }
  const ready = !nextAt || nextAt.getTime() <= Date.now();
  return {
    gift: { available: active && ready, maxHTG: LOYAL_GIFT_MAX_HTG, nextAt: nextAt && !ready ? nextAt.toISOString() : null },
    needed: LOYAL_NEEDED, count, active, bonus: Number(r?.bonus ?? 0),
    until: active && until ? until.toISOString() : null,
    daysLeft: active && until ? Math.max(0, Math.ceil((until.getTime() - Date.now()) / 86_400_000)) : null,
    remaining: Math.max(0, LOYAL_NEEDED - count),
  };
}

/** Personnes dont le badge se termine dans 6 à 8 jours (pour les prévenir : un événement de plus le renouvelle). */
export async function loyaltyEnding(): Promise<{ user_id: string; until: Date }[]> {
  return all<{ user_id: string; until: Date }>(
    `select user_id, last + interval '${LOYAL_VALID_MONTHS} months' as until from (${PER_USER}) l
      where l.n >= ${LOYAL_NEEDED} and l.last + interval '${LOYAL_VALID_MONTHS} months' between now() + interval '6 days' and now() + interval '8 days' limit 2000`);
}

// ---------- Parrainage ----------
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(randomBytes(6), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');

/** Code de parrainage personnel (créé à la première demande). */
export async function referralCodeOf(userId: string): Promise<string> {
  const have = await one<{ code: string }>(`select code from member_codes where user_id = $1`, [userId]);
  if (have) return have.code;
  for (let i = 0; i < 5; i++) {
    const code = newCode();
    const r = await one<{ code: string }>(`insert into member_codes (code, user_id) values ($1,$2) on conflict do nothing returning code`, [code, userId]);
    if (r) return r.code;
    const again = await one<{ code: string }>(`select code from member_codes where user_id = $1`, [userId]);
    if (again) return again.code;
  }
  throw new Error('code de parrainage');
}

export interface ReferralState { code: string; invited: number; rewarded: number; referredBy: boolean }
export async function referralOf(userId: string): Promise<ReferralState> {
  const code = await referralCodeOf(userId);
  const s = await one<{ invited: string; rewarded: string }>(`select count(*) as invited, count(*) filter (where rewarded_at is not null) as rewarded from referrals where referrer_id = $1`, [userId]);
  const by = await one(`select 1 from referrals where referred_id = $1`, [userId]);
  return { code, invited: Number(s?.invited ?? 0), rewarded: Number(s?.rewarded ?? 0), referredBy: !!by };
}

/** Un compte récent, sans billet utilisé, rattache son parrain (une seule fois, jamais soi-même). Retourne un message d'erreur ou null. */
export async function claimReferral(userId: string, codeRaw: string): Promise<string | null> {
  const code = codeRaw.trim().toUpperCase();
  const owner = await one<{ user_id: string }>(`select user_id from member_codes where code = $1`, [code]);
  if (!owner) return 'Code de parrainage inconnu';
  if (owner.user_id === userId) return 'Vous ne pouvez pas vous parrainer vous-même';
  if (await one(`select 1 from referrals where referred_id = $1`, [userId])) return 'Vous avez déjà un parrain';
  const me = await one<{ created_at: Date }>(`select created_at from users where id = $1`, [userId]);
  if (!me || Date.now() - me.created_at.getTime() > 14 * 86_400_000) return 'Le parrainage est réservé aux nouveaux comptes (14 jours)';
  const used = await one(`select 1 from tickets t join orders o on o.id = t.order_id where o.user_id = $1 and t.status = 'used' limit 1`, [userId]);
  if (used) return 'Le parrainage est réservé aux personnes qui ne sont pas encore venues à un événement';
  await one(`insert into referrals (referred_id, referrer_id, code) values ($1,$2,$3) on conflict do nothing`, [userId, owner.user_id, code]);
  return null;
}

/**
 * À la première entrée réelle d'une personne parrainée (billet scanné), le parrain et le filleul gagnent chacun 1 événement bonus pour le badge Fidèle.
 * Récompense non monétaire : elle ne peut pas être obtenue avec de faux comptes sans vraie présence à un événement.
 */
export async function rewardReferralForOrder(orderId: string): Promise<boolean> {
  const r = await one<{ referred_id: string; referrer_id: string }>(
    `select r.referred_id, r.referrer_id from referrals r join orders o on o.user_id = r.referred_id where o.id = $1 and r.rewarded_at is null`, [orderId]);
  if (!r) return false;
  const done = await tx(async (q) => {
    const upd = await q.query(`update referrals set rewarded_at = now() where referred_id = $1 and rewarded_at is null returning referred_id`, [r.referred_id]);
    if (!upd.rowCount) return false;
    for (const uid of [r.referrer_id, r.referred_id]) await q.query(`insert into referral_bonus (id, user_id, referral_id) values ($1,$2,$3)`, [newId('rb'), uid, r.referred_id]);
    return true;
  });
  if (done) await notifyUsers([r.referrer_id, r.referred_id], { title: 'Parrainage récompensé', body: 'Un événement bonus est ajouté à votre badge Fidèle.', url: '/compte', channel: 'updates' }).catch(() => 0);
  return done;
}
