import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Lock, Pause, Play, Rocket, Square } from 'lucide-react';
import { DEMO, listOrganizerEvents } from '@/services/api';
import { createBoost, estimateBoost, getBoostConfig, listBoosts, pauseBoost, stopBoost, type BoostEstimate, type BoostState, type OrgBoost, type Placement } from '@/services/premium';
import { categories } from '@/data/catalog';
import { COUNTRIES, KNOWN_CITIES, countryName } from '@/data/countries';
import { orgOf } from '@/lib/permissions';
import { useAsync, useTitle } from '@/lib/hooks';
import { useApp } from '@/store/app';
import { dateShort, moneyRaw, num, platformMoney } from '@/lib/format';
import { Badge, Button, Card, Chip, EmptyState, Field, Input, Loading, PageHeader, Segmented, Select, type Tone } from '@/components/ui';

const STATE: Record<BoostState, { l: string; tone: Tone }> = {
  pending: { l: 'En attente de paiement', tone: 'amber' }, active: { l: 'En cours', tone: 'green' }, paused: { l: 'En pause', tone: 'amber' },
  ended: { l: 'Terminé', tone: 'gray' }, canceled: { l: 'Arrêté', tone: 'red' }, failed: { l: 'Paiement échoué', tone: 'red' },
};
const METHODS: { v: string; l: string }[] = [{ v: 'moncash', l: 'MonCash' }, { v: 'natcash', l: 'NatCash' }, { v: 'kashpaw', l: 'KashPaw' }, { v: 'card', l: 'Carte bancaire' }];
const PLACES: { v: Placement; l: string; d: string }[] = [
  { v: 'home', l: 'Accueil', d: 'En haut de la page d’accueil' }, { v: 'explore', l: 'Explorer', d: 'En tête de la page de recherche' }, { v: 'feed', l: 'Fil d’actualité', d: 'En haut du fil' },
];

/** Boost façon « Meta Ads » : objectif, audience, emplacements, budget par jour, durée ; résultats en direct, pause et arrêt. */
export default function Boosts() {
  const { t, lang, toast, user } = useApp();
  useTitle(t('Boost'));
  const [params] = useSearchParams();
  const orgId = orgOf(user);
  const cfg = useAsync(() => (DEMO ? Promise.resolve(null) : getBoostConfig()), []);
  const list = useAsync(() => (DEMO ? Promise.resolve(null) : listBoosts()), []);
  const evs = useAsync(() => (DEMO ? Promise.resolve(null) : listOrganizerEvents(orgId)), [orgId]);
  const [eventId, setEventId] = useState(params.get('e') ?? '');
  const [objective, setObjective] = useState<'views' | 'sales'>('sales');
  const [country, setCountry] = useState('HT');
  const [cities, setCities] = useState<string[]>([]);
  const [city, setCity] = useState('');
  const [interests, setInterests] = useState<string[]>([]);
  const [placements, setPlacements] = useState<Placement[]>(['home', 'explore', 'feed']);
  const [daily, setDaily] = useState('');
  const [days, setDays] = useState('5');
  const [method, setMethod] = useState('moncash');
  const [busy, setBusy] = useState(false);
  const [est, setEst] = useState<BoostEstimate | null>(null);
  const c = cfg.data;
  useEffect(() => { if (c && !daily) setDaily(String(c.minDaily * 2)); }, [c, daily]);
  const perDay = Number(daily) || 0;
  const length = Number(days) || 0;
  const valid = !!c && perDay >= c.minDaily && length >= 1 && length <= c.maxDays;
  const audienceKey = JSON.stringify({ country, cities, interests });
  const audience = JSON.parse(audienceKey) as { country: string; cities: string[]; interests: string[] };
  useEffect(() => {
    if (!valid) { setEst(null); return; }
    const timer = window.setTimeout(() => { estimateBoost({ audience: JSON.parse(audienceKey), daily: perDay, days: length }).then(setEst).catch(() => setEst(null)); }, 400);
    return () => window.clearTimeout(timer);
  }, [valid, perDay, length, audienceKey]);

  if (DEMO) return <EmptyState icon={<Lock className="h-5 w-5" />} title={t('Programme disponible sur le site en ligne')} body={t('Le boost nécessite le serveur.')} />;
  if (!c || !list.data || !evs.data) return <Loading />;
  const now = new Date().toISOString().slice(0, 16);
  const eligible = evs.data.filter((e) => e.status === 'published' && !e.private && e.end >= now);
  const budget = perDay * length;
  const due = c.free ? 0 : Math.max(0, budget - c.credit);
  const htg = (n: number) => moneyRaw(Math.round(n), 'HTG', lang);
  const price = (n: number) => platformMoney(n, c.billingCurrency, lang);
  const toggle = <T,>(list_: T[], v: T) => (list_.includes(v) ? list_.filter((x) => x !== v) : [...list_, v]);
  const addCity = () => {
    const v = city.trim();
    if (v && !cities.includes(v)) setCities([...cities, v]);
    setCity('');
  };

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try { await fn(); toast(ok); list.reload(); cfg.reload(); } catch (e) { toast(e instanceof Error ? e.message : t('Action impossible. Réessayez.'), 'error'); }
  };
  const launch = async () => {
    if (!eventId) return toast(t('Choisissez un événement'), 'error');
    if (!placements.length) return toast(t('Choisissez au moins un emplacement'), 'error');
    if (!valid) return toast(t('Vérifiez le budget par jour et la durée'), 'error');
    setBusy(true);
    try {
      const r = await createBoost({ eventId, objective, audience, placements, daily: perDay, days: length, method });
      if (r.payUrl) { window.location.assign(r.payUrl); return; }
      toast(r.paid ? t('Campagne lancée') : t('Demande enregistrée : la campagne démarre dès que l’administration a confirmé votre paiement.'));
      list.reload(); cfg.reload();
    } catch (e) {
      toast(e instanceof Error ? e.message : t('Action impossible. Réessayez.'), 'error');
    } finally {
      setBusy(false);
    }
  };
  const who = (b: OrgBoost) => [b.audience.cities.join(', ') || (b.audience.country ? countryName(b.audience.country, lang) : t('Tous les pays')), b.audience.interests.map((i) => t(categories.find((x) => x.id === i)?.label ?? i)).join(', ')].filter(Boolean).join(' · ');

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <PageHeader title={t('Boost')} subtitle={t('Faites la publicité d’un événement : choisissez qui le voit, où, et votre budget.')} />
      {c.credit > 0 && <Card><p className="text-sm font-semibold">{t('Crédit boost disponible : {amount}. Il est utilisé en premier.', { amount: htg(c.credit) })}</p></Card>}
      {!c.enabled ? <Card><p className="text-sm text-ink-soft">{t('Le boost n’est pas disponible pour le moment.')}</p></Card> : !eligible.length ? (
        <Card><p className="text-sm text-ink-soft">{t('Aucun événement publié et à venir à booster.')}</p></Card>
      ) : (
        <Card>
          <h2 className="mb-3 font-bold">{t('Nouvelle campagne')}</h2>
          <div className="space-y-5">
            <Field label={t('Événement')}>
              <Select value={eventId} onChange={(e) => setEventId(e.target.value)}>
                <option value="">{t('Choisir…')}</option>
                {eligible.map((e) => <option key={e.id} value={e.id}>{e.title}</option>)}
              </Select>
            </Field>
            <div>
              <p className="mb-1.5 text-sm font-semibold">{t('Objectif')}</p>
              <Segmented label={t('Objectif')} value={objective} onChange={(v) => setObjective(v as 'views' | 'sales')} options={[{ value: 'sales', label: t('Vendre des billets') }, { value: 'views', label: t('Faire connaître') }]} />
            </div>
            <fieldset className="space-y-3">
              <legend className="mb-1.5 text-sm font-semibold">{t('Audience')}</legend>
              <Field label={t('Pays')}>
                <Select value={country} onChange={(e) => { setCountry(e.target.value); setCities([]); }}>
                  <option value="">{t('Tous les pays')}</option>
                  {[...COUNTRIES].sort((a, b) => countryName(a, lang).localeCompare(countryName(b, lang), lang)).map((x) => <option key={x} value={x}>{countryName(x, lang)}</option>)}
                </Select>
              </Field>
              <div className="flex items-end gap-2">
                <div className="flex-1">
                  <Field label={t('Villes (vide : tout le pays)')}>
                    <Input list="boost-cities" value={city} onChange={(e) => setCity(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addCity(); } }} autoComplete="off" />
                  </Field>
                  <datalist id="boost-cities">{KNOWN_CITIES.filter((k) => !country || k.country === country).map((k) => <option key={`${k.country}-${k.city}`} value={k.city} />)}</datalist>
                </div>
                <Button variant="outline" onClick={addCity}>{t('Ajouter')}</Button>
              </div>
              {cities.length > 0 && <div className="flex flex-wrap gap-2">{cities.map((x) => <Chip key={x} active onClick={() => setCities(cities.filter((y) => y !== x))}>{x} ✕</Chip>)}</div>}
              <p className="text-xs text-ink-muted">{t('Centres d’intérêt (aucun : tout le monde)')}</p>
              <div className="flex flex-wrap gap-2">{categories.map((x) => <Chip key={x.id} active={interests.includes(x.id)} onClick={() => setInterests(toggle(interests, x.id))}>{t(x.label)}</Chip>)}</div>
            </fieldset>
            <fieldset>
              <legend className="mb-1.5 text-sm font-semibold">{t('Emplacements')}</legend>
              <div className="grid gap-2 sm:grid-cols-3">
                {PLACES.map((p) => (
                  <label key={p.v} className="flex cursor-pointer items-start gap-3 rounded-2xl border border-line p-3">
                    <input type="checkbox" checked={placements.includes(p.v)} onChange={() => setPlacements(toggle(placements, p.v))} className="mt-1 h-4 w-4 accent-current" />
                    <span><span className="block text-sm font-bold">{t(p.l)}</span><span className="text-xs text-ink-muted">{t(p.d)}</span></span>
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('Budget par jour (HTG)')} hint={t('Minimum {amount}', { amount: htg(c.minDaily) })}><Input type="text" inputMode="numeric" value={daily} onChange={(e) => setDaily(e.target.value.replace(/\D/g, ''))} /></Field>
              <Field label={t('Durée (jours)')} hint={t('{n} jours au maximum', { n: c.maxDays })}><Input type="text" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value.replace(/\D/g, ''))} /></Field>
            </div>
            <div className="rounded-2xl bg-canvas p-4 text-sm" aria-live="polite">
              <p className="font-bold">{t('Budget total : {amount}', { amount: price(budget) })}</p>
              {est && <p className="mt-1 text-ink-soft">{t('Jusqu’à {impressions} affichages · {audience} comptes correspondent à cette audience', { impressions: num(est.impressions, lang), audience: num(est.audience, lang) })}</p>}
              <p className="mt-1 text-xs text-ink-muted">{t('Prix : {amount} pour 1 000 affichages. Une même personne compte au plus une fois par jour. Ce qui n’est pas dépensé devient un crédit pour un prochain boost.', { amount: htg(c.cpm) })}</p>
            </div>
            {c.onlinePayment && due > 0 && <div className="max-w-xs"><Field label={t('Moyen de paiement')}><Select value={method} onChange={(e) => setMethod(e.target.value)}>{METHODS.map((m) => <option key={m.v} value={m.v}>{t(m.l)}</option>)}</Select></Field></div>}
            {!c.onlinePayment && due > 0 && <p className="rounded-2xl bg-canvas p-3 text-sm text-ink-soft">{t('Le paiement en ligne n’est pas encore disponible : votre demande est enregistrée et l’administration la confirme dès réception de votre paiement.')}</p>}
            <Button loading={busy} disabled={c.slotsLeft === 0 && !c.free} onClick={launch}><Rocket className="h-4 w-4" aria-hidden /> {c.free ? t('Lancer gratuitement') : t('Lancer pour {price}', { price: price(due) })}</Button>
          </div>
        </Card>
      )}

      <section aria-labelledby="h-bl">
        <h2 id="h-bl" className="mb-3 text-lg font-extrabold">{t('Mes campagnes')}</h2>
        {!list.data.length ? <p className="text-sm text-ink-muted">{t('Aucun boost pour le moment.')}</p> : (
          <ul className="space-y-3">
            {list.data.map((b) => (
              <li key={b.id}>
                <Card>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="min-w-0 truncate font-bold">{b.event}</p>
                    <Badge tone={STATE[b.state].tone}>{t(STATE[b.state].l)}</Badge>
                  </div>
                  <p className="mt-1 text-xs text-ink-muted">
                    {b.campaign ? `${b.objective === 'sales' ? t('Vendre des billets') : t('Faire connaître')} · ${who(b)} · ` : ''}{b.days} {t('jours')}
                    {b.startsAt && b.endsAt ? ` · ${dateShort(b.startsAt, lang)} → ${dateShort(b.endsAt, lang)}` : ''}
                  </p>
                  <dl className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
                    {(b.campaign
                      ? [[t('Dépensé'), `${htg(b.spent)} / ${htg(b.budget)}`], [t('Affichages'), num(b.impressions, lang)], [t('Clics'), `${num(b.clicks, lang)}${b.impressions ? ` (${((b.clicks / b.impressions) * 100).toFixed(1)} %)` : ''}`], [t('Billets vendus'), num(b.tickets, lang)]]
                      : [[t('Montant'), htg(b.amount)], [t('Vues'), num(b.views, lang)], [t('Billets vendus'), num(b.tickets, lang)]]
                    ).map(([k, v]) => <div key={k}><dt className="text-xs text-ink-muted">{k}</dt><dd className="font-bold">{v}</dd></div>)}
                  </dl>
                  {b.campaign && (b.state === 'active' || b.state === 'paused' || b.state === 'pending') && (
                    <div className="mt-3 flex gap-2">
                      {b.state === 'active' && <Button size="sm" variant="outline" onClick={() => run(() => pauseBoost(b.id, true), t('Campagne en pause'))}><Pause className="h-4 w-4" aria-hidden /> {t('Mettre en pause')}</Button>}
                      {b.state === 'paused' && <Button size="sm" variant="soft" onClick={() => run(() => pauseBoost(b.id, false), t('Campagne relancée'))}><Play className="h-4 w-4" aria-hidden /> {t('Reprendre')}</Button>}
                      <Button size="sm" variant="ghost" onClick={() => run(() => stopBoost(b.id), t('Campagne arrêtée : le reste est en crédit'))}><Square className="h-4 w-4" aria-hidden /> {t('Arrêter')}</Button>
                    </div>
                  )}
                </Card>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
