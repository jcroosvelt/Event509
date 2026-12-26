import { useCallback, useEffect, useState } from 'react';
import { VerifiedBadge } from '@/components/VerifiedBadge';
import { useParams, useSearchParams } from 'react-router-dom';
import { CalendarX, Check, Clapperboard, Facebook, Globe, Instagram, Link2, Linkedin, MapPin, Newspaper, Share2, Youtube } from 'lucide-react';
import { DEMO, getOrganizerPage } from '@/services/api';
import { MessageOrganizer } from '@/components/MessageOrganizer';
import { useAsync, useTitle } from '@/lib/hooks';
import { useApp } from '@/store/app';
import { brandVars } from '@/lib/brandColor';
import { communityAvailable, getOrgPosts, getOrgStories, type FeedPost, type StoryGroup } from '@/services/community';
import { PostCard, PostComposer } from '@/components/PostCard';
import { StoryViewer } from '@/components/Stories';
import { Avatar, Button, Card, EmptyState, Loading, SectionHeader } from '@/components/ui';
import { cx, dateShort, num } from '@/lib/format';
import { EventCard } from '@/components/events';
import NotFound from './NotFound';
import { safeHref } from '@/lib/safeUrl';
import { countryName } from '@/data/countries';

const TABS = [['publications', 'Publications'], ['evenements', 'Événements'], ['reels', 'Reels'], ['apropos', 'À propos']] as const;
type Tab = (typeof TABS)[number][0];

/** Publications de l'organisateur ; « videos » : les reels (publications avec vidéo). */
function OrgPosts({ orgId, videos, mine }: { orgId: string; videos?: boolean; mine: boolean }) {
  const { t } = useApp();
  const [items, setItems] = useState<FeedPost[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    if (!communityAvailable) { setItems([]); return; }
    getOrgPosts(orgId, videos).then((d) => { setItems(d.items); setHasMore(d.hasMore); }).catch(() => setItems([]));
  }, [orgId, videos]);
  useEffect(load, [load]);
  if (!items) return <Loading />;
  const next = async () => {
    setBusy(true);
    try {
      const d = await getOrgPosts(orgId, videos, items[items.length - 1]!.createdAt);
      setItems([...items, ...d.items]);
      setHasMore(d.hasMore);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mx-auto max-w-2xl">
      {mine && !videos && communityAvailable && <PostComposer onDone={load} />}
      {items.length ? (
        <ul className="space-y-4">{items.map((p) => <li key={p.id}><PostCard post={p} onRemoved={load} /></li>)}</ul>
      ) : videos ? (
        <EmptyState icon={<Clapperboard className="h-5 w-5" />} title={t('Aucun reel pour le moment')} body={t('Les vidéos publiées par cet organisateur apparaîtront ici.')} />
      ) : (
        <EmptyState icon={<Newspaper className="h-5 w-5" />} title={t('Aucune publication pour le moment')} body={t('Suivez cet organisateur pour voir ses prochaines publications.')} />
      )}
      {hasMore && <div className="mt-5 text-center"><Button variant="outline" loading={busy} onClick={() => void next()}>{t('Voir plus')}</Button></div>}
    </div>
  );
}

export default function OrganizerPage() {
  const { slug = '' } = useParams();
  const { t, lang, follows, toggleFollow, toast, theme, user } = useApp();
  const { data, loading } = useAsync(() => getOrganizerPage(slug), [slug]);
  const [params, setParams] = useSearchParams();
  const orgId = data?.org.id;
  const [stories, setStories] = useState<StoryGroup[]>([]);
  const [viewing, setViewing] = useState(false);
  const loadStories = useCallback(() => {
    if (!communityAvailable || !orgId) return setStories([]);
    getOrgStories(orgId).then(setStories).catch(() => setStories([]));
  }, [orgId]);
  useEffect(loadStories, [loadStories]);
  useTitle(data?.org.name, data ? { path: `/o/${data.org.slug}`, description: (data.org.bio || `Les événements de ${data.org.name} sur Event509.`).replace(/\s+/g, ' ').slice(0, 200) } : undefined);

  if (loading) return <Loading />;
  if (!data) return <NotFound />;
  const { org, events } = data;
  const following = follows.includes(org.id);
  const now = new Date();
  const upcoming = events.filter((e) => new Date(e.end) >= now);
  const past = events.filter((e) => new Date(e.end) < now).sort((a, b) => b.end.localeCompare(a.end));
  // Page professionnelle : couleur de marque, bannière et réseaux ne s'affichent que pour un organisateur actuellement vérifié
  const pro = !!org.verified;
  const dark = theme === 'dark' || (theme === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  const vars = pro ? brandVars(org.brandColor, dark) : undefined;
  const bannerImg = pro && /^(https?:|\/)/.test(org.cover ?? '');
  const socials: { k: string; label: string; icon: typeof Globe; url: string }[] = pro
    ? [
        { k: 'facebook', label: 'Facebook', icon: Facebook, url: org.socials?.facebook ?? '' }, { k: 'youtube', label: 'YouTube', icon: Youtube, url: org.socials?.youtube ?? '' },
        { k: 'linkedin', label: 'LinkedIn', icon: Linkedin, url: org.socials?.linkedin ?? '' }, { k: 'tiktok', label: 'TikTok', icon: Link2, url: org.socials?.tiktok ?? '' },
        { k: 'x', label: 'X', icon: Link2, url: org.socials?.x ?? '' },
      ].filter((x) => safeHref(x.url))
    : [];
  const tab: Tab = TABS.find(([k]) => k === params.get('onglet'))?.[0] ?? 'publications';
  const hasStory = stories.length > 0;
  const mine = user?.organizerId === org.id;
  const share = () => {
    // Adresse canonique : jamais l'alias /organisateur/…, ni des paramètres de suivi
    const url = `${window.location.origin}/o/${org.slug}`;
    if (typeof navigator.share === 'function') navigator.share({ title: org.name, url }).catch(() => {});
    else navigator.clipboard?.writeText(url).then(() => toast(t('Lien copié')));
  };

  return (
    <div className="mx-auto max-w-7xl px-4 pt-4 sm:px-6 lg:pt-8" style={vars}>
      {/* Le dégradé reste en dessous : si l'image de la bannière ne charge pas, il apparaît à sa place */}
      <div
        className="-mx-4 h-40 overflow-hidden sm:mx-0 sm:h-56 sm:rounded-4xl"
        style={{ background: vars || bannerImg ? 'linear-gradient(135deg, rgb(var(--brand)) 0%, rgb(var(--brand-dark)) 100%)' : org.cover }}
        aria-hidden
      >
        {bannerImg && <img src={org.cover} alt="" className="h-full w-full object-cover" decoding="async" onError={(e) => { e.currentTarget.style.display = 'none'; }} />}
      </div>
      <Card className="relative -mt-12 mx-auto max-w-4xl sm:-mt-16">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
          {/* Photo de profil : anneau coloré quand il y a une story ; toucher pour la voir */}
          {hasStory ? (
            <button type="button" onClick={() => setViewing(true)} aria-label={t('Voir les stories de {name}', { name: org.name })} className={cx('-mt-14 self-start rounded-full p-[3px] sm:self-auto', stories[0]!.seen ? 'bg-line' : 'bg-brand-grad')}>
              <span className="block rounded-full bg-surface p-[3px]"><Avatar name={org.avatar} src={org.logo} size={88} /></span>
            </button>
          ) : <Avatar name={org.avatar} src={org.logo} size={88} className="-mt-14 ring-4 ring-surface" />}
          <div className="min-w-0 flex-1">
            <h1 className="flex items-center gap-2 text-2xl font-extrabold tracking-tight">
              {org.name} {org.verified && <VerifiedBadge size={26} />}
            </h1>
            <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-muted">
              <span className="flex items-center gap-1"><MapPin className="h-3.5 w-3.5" aria-hidden /> {org.city}</span>
              <span>{t('{n} abonnés', { n: num(org.followers + (DEMO && following ? 1 : 0), lang) })}</span>
              <span>{t('{n} événements', { n: org.eventsCount })}</span>
              {pro && org.verifiedSince && <span>{t('Certifié depuis le {date}', { date: dateShort(org.verifiedSince, lang) })}</span>}
            </p>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" onClick={share} aria-label={t('Partager')}><Share2 className="h-4 w-4" aria-hidden /></Button>
            <MessageOrganizer organizerId={org.id} organizerName={org.name} />
            <Button
              variant={following ? 'soft' : 'primary'}
              aria-pressed={following}
              onClick={() => {
                if (!toggleFollow(org.id)) { toast(t('Connectez-vous pour suivre un organisateur'), 'error'); return; }
                toast(following ? t('Vous ne suivez plus {name}', { name: org.name }) : t('Vous suivez {name}. Vous serez prévenu de ses nouveaux événements.', { name: org.name }));
              }}
            >
              {following && <Check className="h-4 w-4" aria-hidden />} {following ? t('Abonné') : t('Suivre')}
            </Button>
          </div>
        </div>
        {org.bio && <p className="mt-4 text-ink-soft">{org.bio}</p>}
        <nav className="-mb-2 mt-4 flex gap-1 overflow-x-auto border-t border-line pt-3" aria-label={t('Sections du profil')}>
          {TABS.map(([k, l]) => (
            <button key={k} type="button" aria-current={tab === k ? 'page' : undefined} onClick={() => setParams(k === 'publications' ? {} : { onglet: k }, { replace: true })}
              className={cx('shrink-0 rounded-full px-4 py-2 text-sm font-bold', tab === k ? 'bg-brand/10 text-brand-ink' : 'text-ink-muted hover:bg-canvas')}>{t(l)}</button>
          ))}
        </nav>
      </Card>

      {tab === 'publications' && (
        <>
          {upcoming.length > 0 && (
            <section aria-labelledby="h-next" className="mt-6">
              <SectionHeader id="h-next" title={t('Prochains événements')} />
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">{upcoming.slice(0, 4).map((e) => <EventCard key={e.id} event={e} />)}</div>
            </section>
          )}
          <section className="mt-6 pb-6" aria-label={t('Publications')}><OrgPosts key="posts" orgId={org.id} mine={mine} /></section>
        </>
      )}
      {tab === 'reels' && <section className="mt-6 pb-6" aria-label="Reels"><OrgPosts key="reels" orgId={org.id} videos mine={mine} /></section>}
      {tab === 'apropos' && (
        <Card className="mx-auto mt-6 max-w-2xl">
          <h2 className="mb-3 text-lg font-extrabold">{t('À propos')}</h2>
          <p className="whitespace-pre-wrap text-ink-soft">{org.bio || t('Pas encore de description.')}</p>
          <ul className="mt-4 space-y-2 text-sm text-ink-soft">
            {(org.city || org.country) && <li className="flex items-center gap-2"><MapPin className="h-4 w-4 shrink-0" aria-hidden /> {[org.city, org.country && countryName(org.country, lang)].filter(Boolean).join(', ')}</li>}
            <li>{t('{n} abonnés', { n: num(org.followers + (DEMO && following ? 1 : 0), lang) })} · {t('{n} événements', { n: org.eventsCount })}</li>
            {pro && org.verifiedSince && <li>{t('Certifié depuis le {date}', { date: dateShort(org.verifiedSince, lang) })}</li>}
          </ul>
          {(org.website || org.instagram || socials.length > 0) && (
            <div className="mt-3 flex flex-wrap gap-4 text-sm font-semibold">
              {safeHref(org.website) && <a href={safeHref(org.website)} target="_blank" rel="noreferrer noopener" className="flex items-center gap-1.5 text-brand-ink"><Globe className="h-4 w-4" aria-hidden /> {(safeHref(org.website) ?? '').replace(/^https?:\/\//, '')}</a>}
              {org.instagram && <span className="flex items-center gap-1.5 text-ink-soft"><Instagram className="h-4 w-4" aria-hidden /> {org.instagram}</span>}
              {socials.map((x) => <a key={x.k} href={safeHref(x.url)} target="_blank" rel="noreferrer noopener" className="flex items-center gap-1.5 text-brand-ink"><x.icon className="h-4 w-4" aria-hidden /> {x.label}<span className="sr-only"> ({t('nouvel onglet')})</span></a>)}
            </div>
          )}
        </Card>
      )}
      {tab === 'evenements' && (
        <>
      <section aria-labelledby="h-up" className="mt-10">
        <SectionHeader id="h-up" title={t('Prochains événements')} />
        {upcoming.length ? (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">{upcoming.map((e) => <EventCard key={e.id} event={e} />)}</div>
        ) : (
          <EmptyState icon={<CalendarX className="h-5 w-5" />} title={t('Aucun événement à venir')} body={t('Suivez cet organisateur pour être prévenu de ses prochaines dates.')} />
        )}
      </section>

      {past.length > 0 && (
        <section aria-labelledby="h-past" className="mt-10 pb-6">
          <SectionHeader id="h-past" title={t('Événements précédents')} />
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">{past.slice(0, 12).map((e) => <EventCard key={e.id} event={e} />)}</div>
        </section>
      )}
        </>
      )}
      {viewing && hasStory && <StoryViewer groups={stories} start={0} onClose={() => { setViewing(false); loadStories(); }} />}
    </div>
  );
}
