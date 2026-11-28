import { createHmac } from 'node:crypto';
import { all, db, one } from './db.js';
import { newId } from './auth.js';
import { notifyUsers } from './push.js';

/**
 * Détection de fraude à la carte : chaque commande payante en ligne reçoit un score de risque calculé sur des signaux simples.
 *  - essais à la chaîne (test de cartes volées) : beaucoup de commandes ou de paiements en attente en peu de temps
 *  - une même connexion qui sert plusieurs comptes
 *  - compte tout neuf qui commande gros, montant ou quantité inhabituels, adresse e-mail jetable
 * Risque élevé : la commande est refusée (message clair) ; moyen : elle passe mais l'administration est prévenue et peut la revoir.
 * On ne garde jamais l'adresse IP : seulement une empreinte non réversible, utile pour compter.
 */
export type RiskLevel = 'low' | 'medium' | 'high';
export interface Risk { score: number; level: RiskLevel; reasons: string[] }

const DISPOSABLE = new Set(['mailinator.com', 'guerrillamail.com', 'sharklasers.com', 'yopmail.com', 'tempmail.com', '10minutemail.com', 'trashmail.com', 'throwawaymail.com', 'getnada.com', 'maildrop.cc']);
export const MEDIUM_AT = 40;
export const HIGH_AT = 70;

export const ipHashOf = (ip: string | undefined) => (ip ? createHmac('sha256', process.env.JWT_SECRET ?? 'x').update(`ip:${ip}`).digest('hex').slice(0, 24) : '');

export async function assessOrder(i: { userId: string; ipHash: string; email: string; amountHTG: number; qty: number }): Promise<Risk> {
  const reasons: string[] = [];
  let score = 0;
  const add = (n: number, why: string) => { score += n; reasons.push(why); };
  const recent = await one<{ orders: string; events: string }>(
    `select count(*) as orders, count(distinct o.event_id) as events from orders o where o.user_id = $1 and o.created_at > now() - interval '10 minutes'`, [i.userId]);
  const n10 = Number(recent?.orders ?? 0);
  if (n10 >= 6) add(50, 'Beaucoup de commandes en 10 minutes');
  else if (n10 >= 3) add(30, 'Plusieurs commandes en 10 minutes');
  if (Number(recent?.events ?? 0) >= 4) add(20, 'Plusieurs événements différents en 10 minutes');
  const pending = Number((await one<{ n: string }>(`select count(*) as n from orders where user_id = $1 and status = 'pending' and created_at > now() - interval '1 hour'`, [i.userId]))?.n ?? 0);
  if (pending >= 4) add(25, 'Paiements en attente répétés (essais de cartes ?)');
  if (i.ipHash) {
    const users = Number((await one<{ n: string }>(`select count(distinct user_id) as n from order_signals where ip_hash = $1 and created_at > now() - interval '1 hour'`, [i.ipHash]))?.n ?? 0);
    if (users >= 3) add(40, 'Une même connexion sert plusieurs comptes');
  }
  const acc = await one<{ created_at: Date }>(`select created_at from users where id = $1`, [i.userId]);
  const ageH = acc ? (Date.now() - acc.created_at.getTime()) / 3_600_000 : 9999;
  if (ageH < 1 && i.amountHTG >= 20_000) add(25, 'Compte créé il y a moins d’une heure, montant élevé');
  if (i.amountHTG >= 100_000) add(25, 'Montant très élevé');
  if (i.qty >= 8) add(15, 'Grande quantité de billets');
  if (DISPOSABLE.has(i.email.split('@')[1] ?? '')) add(20, 'Adresse e-mail jetable');
  return { score, level: score >= HIGH_AT ? 'high' : score >= MEDIUM_AT ? 'medium' : 'low', reasons };
}

/** Garde une trace de la commande (score + signaux) ; prévient l'administration pour un risque moyen ou élevé. */
export async function recordSignal(i: { orderId: string | null; userId: string; ipHash: string; email: string; amountHTG: number; risk: Risk; blocked: boolean }) {
  const id = newId('fr');
  await db().query(
    `insert into order_signals (id, order_id, user_id, ip_hash, email, amount_htg, score, level, reasons, blocked) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, i.orderId, i.userId, i.ipHash, i.email, Math.round(i.amountHTG), i.risk.score, i.risk.level, JSON.stringify(i.risk.reasons), i.blocked]);
  if (i.risk.level !== 'low') {
    const admins = (await all<{ id: string }>(`select id from users where role = 'admin' and status = 'active' limit 20`)).map((a) => a.id);
    if (admins.length) await notifyUsers(admins, { title: i.blocked ? 'Paiement bloqué (risque élevé)' : 'Paiement à vérifier (risque moyen)', body: `Score ${i.risk.score} : ${i.risk.reasons.slice(0, 2).join(' · ')}`, url: '/admin/fraude', channel: 'updates' }).catch(() => 0);
  }
  return id;
}
