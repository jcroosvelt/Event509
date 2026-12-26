import type { EventItem } from '../../src/types.js';
import { all, db, one, tx } from './db.js';
import { newId } from './auth.js';
import { claimOnce, notifyUsers } from './push.js';
import { cleanText, likesFor, type SocialDeps } from './social.js';
import { attachMedia, dropMedia, mediaFor, TEXT_STYLES, type MediaOut } from './media.js';
import type { Ctx, UserRow } from './routes.js';
import { loyaltyOf } from './loyalty.js';

/**
 * Publications du fil d'actualité : texte avec effet, photos, GIF, vidéos, autocollants.
 * - Seules les organisations publient (droit « événements ») : leurs abonnés voient la publication dans leur fil.
 * - Les membres ne publient pas : ils aiment et commentent les publications (texte, photos, GIF, vidéos, autocollants).
 * On ne voit d'un membre que son nom (prénom et initiale) et sa photo.
 */

type Handler = (c: Ctx) => Promise<unknown>;
export const MAX_POST = 2000;
export const STORY_HOURS = 24;

const shortName = (name: string) => {
  const [first, ...rest] = (name || '').trim().split(/\s+/);
  return rest.length ? `${first} ${rest[rest.length - 1]![0]!.toUpperCase()}.` : first || 'Membre';
};

export interface PostRow {
  id: string; user_id: string; organizer_id: string | null; event_id: string | null; body: string; style: string | null; created_at: Date; kind?: string; expires_at?: Date | null;
  name: string | null; avatar: string | null; org_name: string | null; org_logo: string | null; org_slug: string | null; org_verified: boolean | null;
  ev_slug: string | null; ev_title: string | null; likes?: string; comments?: string; liked?: boolean;
}

export const POST_SELECT = `select p.id, p.user_id, p.organizer_id, p.event_id, p.body, p.style, p.created_at, p.kind, p.expires_at,
  u.data->>'name' as name, u.data->>'avatarUrl' as avatar, o.data->>'name' as org_name, o.data->>'logo' as org_logo, o.data->>'slug' as org_slug,
  (o.data->>'verified')::boolean as org_verified, e.slug as ev_slug, e.data->>'title' as ev_title,
  (select count(*) from post_likes l where l.post_id = p.id) as likes,
  (select count(*) from post_comments pc where pc.post_id = p.id and not pc.hidden) as comments,
  exists (select 1 from post_likes l2 where l2.post_id = p.id and l2.user_id = @VIEWER@) as liked
  from posts p join users u on u.id = p.user_id left join organizers o on o.id = p.organizer_id left join events e on e.id = p.event_id`;

/** Lecture des publications : @VIEWER@ devient le paramètre SQL qui porte l'identifiant de la personne connectée (ou ''). */
export const postSelect = (viewerParam: number) => POST_SELECT.split('@VIEWER@').join('$' + String(viewerParam));

export function postOut(p: PostRow, media: MediaOut[], viewer: UserRow | null, teamOrgId?: string | null) {
  const asOrg = !!p.organizer_id;
  return {
    id: p.id, body: p.body, style: p.style || 'plain', createdAt: p.created_at.toISOString(), media, kind: p.kind === 'story' ? 'story' : 'post', expiresAt: p.expires_at ? p.expires_at.toISOString() : undefined,
    likes: Number(p.likes ?? 0), commentCount: Number(p.comments ?? 0), liked: p.liked === true,
    author: asOrg
      ? { name: p.org_name ?? 'Organisateur', avatarUrl: p.org_logo || undefined, isOrganizer: true, verified: p.org_verified === true, orgSlug: p.org_slug ?? undefined }
      : { name: shortName(p.name ?? ''), avatarUrl: p.avatar || undefined, isOrganizer: false, verified: false },
    event: p.event_id ? { id: p.event_id, slug: p.ev_slug ?? '', title: p.ev_title ?? '' } : undefined,
    mine: viewer?.id === p.user_id,
    canDelete: !!viewer && (viewer.id === p.user_id || viewer.role === 'admin' || (!!teamOrgId && teamOrgId === p.organizer_id)),
  };
}

/** Charge médias et auteurs de plusieurs publications. */
export async function postsOut(rows: PostRow[], viewer: UserRow | null) {
  const media = await mediaFor('post', rows.map((r) => r.id));
  return rows.map((r) => postOut(r, media.get(r.id) ?? [], viewer, viewer?.organizer_id));
}

export async function removePost(id: string) {
  await dropMedia('post', [id]);
  await db().query(`delete from posts where id = $1`, [id]);
}

export function postRoutes(h: SocialDeps): [string, string, Handler][] {
  const { fail, str, auth, org, rateLimit, visibleEvent } = h;

  /** Publication visible (non masquée) ; 404 sinon. */
  async function visiblePost(id: string) {
    const r = await one<{ id: string; user_id: string; organizer_id: string | null; hidden: boolean }>(`select id, user_id, organizer_id, hidden from posts where id = $1 and kind = 'post'`, [id]);
    if (!r || r.hidden) fail(404, 'Publication introuvable');
    return r!;
  }

  /** Seules les organisations publient, au nom de leur organisation (droit « événements »). */
  const createPost: Handler = async (c) => {
    const u = auth(c);
    if (u.status !== 'active') fail(403, 'Compte inactif');
    const wantsStory = c.body.story === true;
    // Une story peut aussi être publiée par un membre « Fidèle » (badge actif), pour un événement où il a un billet
    let orgId: string | null = null;
    if (wantsStory && !(u.organizer_id && ['organizer', 'admin'].includes(u.role))) {
      if (!(await loyaltyOf(u.id)).active) fail(403, 'Les stories sont réservées aux organisations et aux membres Fidèles');
      orgId = null;
    } else orgId = org(c, 'events');
    const body = cleanText(c.body.body, MAX_POST);
    const rawMedia = c.body.media;
    const hasMedia = Array.isArray(rawMedia) && rawMedia.length > 0;
    if (!body && !hasMedia) fail(422, 'Écrivez un texte ou ajoutez une photo ou une vidéo');
    // Story : publiée à tout moment (avant, pendant, après l'événement), visible 24 h
    const story = c.body.story === true;
    // Une organisation peut publier la même publication dans le fil ET en story (24 h) en une seule fois
    const both = story && c.body.post === true && !!orgId;
    const asPost = !story || both;
    const style = (TEXT_STYLES as readonly string[]).includes(str(c.body.style, 20)) ? str(c.body.style, 20) : 'plain';
    // Un fond coloré n'a de sens que pour un texte seul : avec des médias on garde le style « plain »
    const finalStyle = hasMedia ? 'plain' : style;
    await rateLimit(story ? `story:${u.id}` : `post:${u.id}`, 20, 60);
    await rateLimit(`post-day:${u.id}`, 100, 24 * 60);
    let ev: EventItem | null = null;
    const eventRef = str(c.body.eventId, 80);
    if (eventRef) {
      ev = await visibleEvent(c, eventRef);
      if (orgId && ev.organizerId !== orgId) fail(403, 'Cet événement n’appartient pas à votre organisation');
    }
    if (!orgId) {
      // Membre Fidèle : la story doit parler d'un événement où il a un billet (elle est vue par ceux qui y vont aussi)
      if (!ev) fail(422, 'Choisissez l’événement de votre story');
      const has = await one(`select 1 from tickets t join orders o on o.id = t.order_id where o.user_id = $1 and t.event_id = $2 and t.status in ('valid','used')`, [u.id, ev!.id]);
      if (!has) fail(403, 'Vous devez avoir un billet pour cet événement');
    }
    if (asPost && body && (await one(`select 1 from posts where user_id = $1 and body = $2 and kind = 'post' and created_at > now() - interval '1 hour'`, [u.id, body]))) fail(409, 'Vous avez déjà publié ce texte');
    const id = newId('po');
    await tx(async (q) => {
      await q.query(`insert into posts (id, user_id, organizer_id, event_id, body, style, kind, expires_at) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, u.id, orgId, ev?.id ?? null, body, finalStyle, asPost ? 'post' : 'story', story ? new Date(Date.now() + STORY_HOURS * 3600_000) : null]);
      await attachMedia(q, fail, 'post', id, u.id, rawMedia);
    });
    // Les abonnés de l'organisation sont prévenus (pas pour la story d'un membre)
    if (orgId) try {
      const orgRow = await one<{ name: string }>(`select data->>'name' as name from organizers where id = $1`, [orgId]);
      const ids = (await all<{ user_id: string }>(`select user_id from follows where organizer_id = $1 and user_id <> $2 limit 5000`, [orgId, u.id])).map((r) => r.user_id);
      for (let i = 0; i < ids.length; i += 100)
        await notifyUsers(ids.slice(i, i + 100), { title: `${orgRow?.name ?? 'Un organisateur'} ${asPost ? 'a publié' : 'a ajouté une story'}`, body: (body || (asPost ? 'Nouvelle publication' : 'Nouvelle story')).slice(0, 100), url: '/fil', channel: 'updates' });
    } catch (e) {
      console.error('[posts] notification', e);
    }
    const row = (await all<PostRow>(`${postSelect(2)} where p.id = $1`, [id, u.id]))[0]!;
    return (await postsOut([row], u))[0];
  };

  const deletePost: Handler = async (c) => {
    const u = auth(c);
    const r = await one<{ user_id: string; organizer_id: string | null }>(`select user_id, organizer_id from posts where id = $1`, [c.params.id]);
    if (!r) fail(404, 'Publication introuvable');
    const allowed = u.id === r!.user_id || u.role === 'admin' || (!!r!.organizer_id && u.organizer_id === r!.organizer_id);
    if (!allowed) fail(404, 'Publication introuvable');
    await removePost(c.params.id!);
    return null;
  };

  /** Publications d'une organisation (page publique de l'organisateur). */
  const orgPosts: Handler = async (c) => {
    const o = await one<{ id: string }>(`select id from organizers where id = $1 or data->>'slug' = $1`, [c.params.id]);
    if (!o) fail(404, 'Organisateur introuvable');
    const before = c.query.before && !Number.isNaN(Date.parse(c.query.before)) ? new Date(c.query.before).toISOString() : null;
    const rows = await all<PostRow>(
      `${postSelect(3)} where p.organizer_id = $1 and p.kind = 'post' and not p.hidden and ($2::timestamptz is null or p.created_at < $2)
         and ($4::boolean is false or exists (select 1 from post_media m where m.owner_kind = 'post' and m.owner_id = p.id and m.kind = 'video'))
       order by p.created_at desc limit 20`, [o!.id, before, c.user?.id ?? '', c.query.video === '1']);
    return { items: await postsOut(rows, c.user), hasMore: rows.length === 20 };
  };

  // ---------- Stories : publiées à tout moment par les organisations, visibles 24 h ----------
  interface StoryGroup { org: { id: string; name: string; logo?: string; slug?: string; verified: boolean }; items: Awaited<ReturnType<typeof postsOut>>; seen: boolean; latest: string }
  async function groupStories(rows: PostRow[], viewer: UserRow | null): Promise<StoryGroup[]> {
    const items = await postsOut(rows, viewer);
    const seenIds = viewer && rows.length ? new Set((await all<{ story_id: string }>(`select story_id from story_views where user_id = $1 and story_id = any($2)`, [viewer.id, rows.map((r) => r.id)])).map((x) => x.story_id)) : new Set<string>();
    const by = new Map<string, StoryGroup>();
    rows.forEach((r, i) => {
      // Story d'un membre Fidèle : groupée par membre (nom court et photo seulement)
      const k = r.organizer_id ?? `u:${r.user_id}`;
      const g = by.get(k) ?? { org: r.organizer_id ? { id: k, name: r.org_name ?? 'Organisateur', logo: r.org_logo || undefined, slug: r.org_slug ?? undefined, verified: r.org_verified === true } : { id: k, name: shortName(r.name ?? ''), logo: r.avatar || undefined, verified: false }, items: [], seen: true, latest: '' };
      g.items.push(items[i]!);
      if (!seenIds.has(r.id)) g.seen = false;
      g.latest = r.created_at.toISOString();
      by.set(k, g);
    });
    // Les stories pas encore vues d'abord, puis les plus récentes
    return [...by.values()].sort((a, b) => (a.seen === b.seen ? (a.latest < b.latest ? 1 : -1) : a.seen ? 1 : -1));
  }
  // Une story a une date d'expiration ; une publication « fil + story » aussi (elle reste ensuite dans le fil)
  const STORY_WHERE = `not p.hidden and p.expires_at > now()`;
  const myStories: Handler = async (c) => {
    const u = auth(c);
    const rows = await all<PostRow>(
      `${postSelect(1)} where ${STORY_WHERE}
         and (p.organizer_id in (select organizer_id from follows where user_id = $1) or p.organizer_id = (select organizer_id from users where id = $1)
              or p.user_id = $1
              or (p.organizer_id is null and p.event_id in (select t.event_id from tickets t join orders o on o.id = t.order_id where o.user_id = $1 and t.status in ('valid', 'used'))))
         and p.user_id not in (select blocked_id from user_blocks where blocker_id = $1)
       order by p.created_at asc limit 300`, [u.id]);
    return { groups: await groupStories(rows, u) };
  };
  const orgStories: Handler = async (c) => {
    const o = await one<{ id: string }>(`select id from organizers where id = $1 or data->>'slug' = $1`, [c.params.id]);
    if (!o) fail(404, 'Organisateur introuvable');
    const rows = await all<PostRow>(`${postSelect(2)} where ${STORY_WHERE} and p.organizer_id = $1 order by p.created_at asc limit 60`, [o!.id, c.user?.id ?? '']);
    return { groups: await groupStories(rows, c.user) };
  };
  /** Stories d'un événement : celles de l'organisation et celles des membres Fidèles qui y vont. */
  const eventStories: Handler = async (c) => {
    const ev = await visibleEvent(c, c.params.id!);
    const viewer = c.user?.id ?? '';
    const rows = await all<PostRow>(
      `${postSelect(2)} where ${STORY_WHERE} and p.event_id = $1 and p.user_id not in (select blocked_id from user_blocks where blocker_id = $2) order by p.created_at asc limit 100`, [ev.id, viewer]);
    return { groups: await groupStories(rows, c.user) };
  };
  const viewStory: Handler = async (c) => {
    const u = auth(c);
    await rateLimit(`storyview:${u.id}`, 300, 60);
    const r = await one(`select 1 from posts where id = $1 and (kind = 'story' or expires_at > now())`, [c.params.id]);
    if (!r) fail(404, 'Story introuvable');
    await db().query(`insert into story_views (story_id, user_id) values ($1,$2) on conflict do nothing`, [c.params.id, u.id]);
    return null;
  };

  // ---------- « J'aime » ----------
  const like = (on: boolean): Handler => async (c) => {
    const u = auth(c);
    // « J'aime » : publications, et stories encore visibles
    const p = await one<{ id: string; user_id: string; kind: string }>(`select id, user_id, kind from posts where id = $1 and not hidden and (kind = 'post' or expires_at > now())`, [c.params.id]);
    if (!p) fail(404, 'Publication introuvable');
    await rateLimit(`like:${u.id}`, 120, 60);
    if (on) {
      const added = await db().query(`insert into post_likes (post_id, user_id) values ($1,$2) on conflict do nothing`, [p!.id, u.id]);
      // L'auteur d'une story est prévenu (une seule fois par personne)
      if (added.rowCount && p!.kind === 'story' && p!.user_id !== u.id && (await claimOnce(`story-like:${p!.id}:${u.id}`))) {
        await notifyUsers([p!.user_id], { title: 'J’aime sur votre story', body: `${shortName((u.data.name as string) ?? '')} aime votre story`, url: '/fil', channel: 'updates' }).catch(() => 0);
      }
    }
    else await db().query(`delete from post_likes where post_id = $1 and user_id = $2`, [p!.id, u.id]);
    const n = Number((await one<{ n: string }>(`select count(*) as n from post_likes where post_id = $1`, [p!.id]))?.n ?? 0);
    return { liked: on, likes: n };
  };

  // ---------- Commentaires des publications ----------
  interface PCRow { id: string; post_id: string; user_id: string; parent_id: string | null; body: string; style: string | null; created_at: Date; name: string | null; avatar: string | null; org_id: string | null }
  const pcOut = (r: PCRow, media: MediaOut[], viewer: UserRow | null, postOrg: string | null, lk: Map<string, { n: number; liked: boolean }>) => ({
    id: r.id, postId: r.post_id, parentId: r.parent_id, body: r.body, style: r.style || 'plain', createdAt: r.created_at.toISOString(), media,
    likes: lk.get(r.id)?.n ?? 0, liked: lk.get(r.id)?.liked ?? false,
    author: { name: shortName(r.name ?? ''), avatarUrl: r.avatar || undefined, isOrganizer: !!r.org_id && r.org_id === postOrg },
    mine: viewer?.id === r.user_id,
    canDelete: !!viewer && (viewer.id === r.user_id || viewer.role === 'admin' || (!!postOrg && viewer.organizer_id === postOrg)),
  });
  const PC_SELECT = `select c.id, c.post_id, c.user_id, c.parent_id, c.body, c.style, c.created_at, u.data->>'name' as name, u.data->>'avatarUrl' as avatar, u.organizer_id as org_id
      from post_comments c join users u on u.id = c.user_id`;

  const listPostComments: Handler = async (c) => {
    const p = await visiblePost(c.params.id!);
    const viewer = c.user?.id ?? '';
    const before = c.query.before && !Number.isNaN(Date.parse(c.query.before)) ? new Date(c.query.before).toISOString() : null;
    const top = await all<PCRow>(
      `${PC_SELECT} where c.post_id = $1 and c.parent_id is null and not c.hidden and ($2::timestamptz is null or c.created_at < $2)
         and c.user_id not in (select blocked_id from user_blocks where blocker_id = $3) order by c.created_at desc limit 30`, [p.id, before, viewer]);
    const ids = top.map((r) => r.id);
    const replies = ids.length ? await all<PCRow>(
      `${PC_SELECT} where c.parent_id = any($1) and not c.hidden and c.user_id not in (select blocked_id from user_blocks where blocker_id = $2) order by c.created_at limit 600`, [ids, viewer]) : [];
    const everyId = [...top, ...replies].map((r) => r.id);
    const media = await mediaFor('pcomment', everyId);
    const lk = await likesFor('pcomment', everyId, viewer);
    const total = Number((await one<{ n: string }>(`select count(*) as n from post_comments where post_id = $1 and not hidden`, [p.id]))?.n ?? 0);
    return {
      total, hasMore: top.length === 30,
      items: top.map((r) => ({ ...pcOut(r, media.get(r.id) ?? [], c.user, p.organizer_id, lk), replies: replies.filter((x) => x.parent_id === r.id).map((x) => pcOut(x, media.get(x.id) ?? [], c.user, p.organizer_id, lk)) })),
    };
  };

  const addPostComment: Handler = async (c) => {
    const u = auth(c);
    if (u.status !== 'active') fail(403, 'Compte inactif');
    const p = await visiblePost(c.params.id!);
    const body = cleanText(c.body.body, 1000);
    const rawMedia = c.body.media;
    const hasMedia = Array.isArray(rawMedia) && rawMedia.length > 0;
    if (!body && !hasMedia) fail(422, 'Écrivez un commentaire ou ajoutez une photo');
    const style = 'plain'; // pas d'effet de texte dans les commentaires
    await rateLimit(`pcomment:${u.id}`, 10, 10);
    await rateLimit(`pcomment-day:${u.id}`, 100, 24 * 60);
    // Réponse : à un commentaire principal ou à une réponse (rattachée alors au commentaire principal, comme sur Facebook)
    let parentId: string | null = null;
    let targetUser: string | null = null;
    const ref = str(c.body.parentId, 60);
    if (ref) {
      const hit = await one<{ id: string; user_id: string; parent_id: string | null }>(`select id, user_id, parent_id from post_comments where id = $1 and post_id = $2 and not hidden`, [ref, p.id]);
      if (!hit) fail(404, 'Commentaire introuvable');
      parentId = hit!.parent_id ?? hit!.id;
      targetUser = hit!.user_id;
    }
    if (body && (await one(`select 1 from post_comments where user_id = $1 and post_id = $2 and body = $3 and created_at > now() - interval '1 hour'`, [u.id, p.id, body]))) fail(409, 'Vous avez déjà publié ce commentaire');
    const id = newId('pc');
    await tx(async (q) => {
      await q.query(`insert into post_comments (id, post_id, user_id, parent_id, body, style) values ($1,$2,$3,$4,$5,$6)`, [id, p.id, u.id, parentId, body, style]);
      await attachMedia(q, fail, 'pcomment', id, u.id, rawMedia, 4);
    });
    try {
      const name = shortName((u.data.name as string) ?? '');
      const blockers = new Set((await all<{ blocker_id: string }>(`select blocker_id from user_blocks where blocked_id = $1`, [u.id])).map((r) => r.blocker_id));
      const notify = [...new Set([targetUser ?? p.user_id, ...(targetUser ? [p.user_id] : [])])].filter((x) => x !== u.id && !blockers.has(x));
      if (notify.length) await notifyUsers(notify, { title: targetUser ? 'Nouvelle réponse' : 'Nouveau commentaire', body: `${name} : ${(body || 'Photo').slice(0, 100)}`, url: '/fil', channel: 'updates' });
    } catch (e) {
      console.error('[posts] notification', e);
    }
    const row = (await all<PCRow>(`${PC_SELECT} where c.id = $1`, [id]))[0]!;
    return { ...pcOut(row, (await mediaFor('pcomment', [id])).get(id) ?? [], u, p.organizer_id, new Map()), replies: [] };
  };

  /** « J'aime » d'un commentaire de publication (ou d'une réponse). */
  const likePostComment = (on: boolean): Handler => async (c) => {
    const u = auth(c);
    const r = await one<{ post_id: string }>(`select post_id from post_comments where id = $1 and not hidden`, [c.params.id]);
    if (!r) fail(404, 'Commentaire introuvable');
    await visiblePost(r!.post_id);
    await rateLimit(`clike:${u.id}`, 200, 60);
    if (on) await db().query(`insert into comment_likes (kind, comment_id, user_id) values ('pcomment', $1, $2) on conflict do nothing`, [c.params.id, u.id]);
    else await db().query(`delete from comment_likes where kind = 'pcomment' and comment_id = $1 and user_id = $2`, [c.params.id, u.id]);
    const n = Number((await one<{ n: string }>(`select count(*) as n from comment_likes where kind = 'pcomment' and comment_id = $1`, [c.params.id]))?.n ?? 0);
    return { liked: on, likes: n };
  };

  const deletePostComment: Handler = async (c) => {
    const u = auth(c);
    const r = await one<{ user_id: string; organizer_id: string | null }>(`select c.user_id, p.organizer_id from post_comments c join posts p on p.id = c.post_id where c.id = $1`, [c.params.id]);
    if (!r) fail(404, 'Commentaire introuvable');
    const allowed = u.id === r!.user_id || u.role === 'admin' || (!!r!.organizer_id && u.organizer_id === r!.organizer_id);
    if (!allowed) fail(404, 'Commentaire introuvable');
    const ids = [c.params.id!, ...(await all<{ id: string }>(`select id from post_comments where parent_id = $1`, [c.params.id])).map((x) => x.id)];
    await dropMedia('pcomment', ids);
    await db().query(`delete from comment_likes where kind = 'pcomment' and comment_id = any($1)`, [ids]);
    await db().query(`delete from post_comments where id = $1`, [c.params.id]);
    return null;
  };

  const blockPostCommenter: Handler = async (c) => {
    const u = auth(c);
    const r = await one<{ user_id: string; name: string | null }>(`select c.user_id, x.data->>'name' as name from post_comments c join users x on x.id = c.user_id where c.id = $1`, [c.params.id]);
    if (!r) fail(404, 'Contenu introuvable');
    if (r!.user_id === u.id) fail(409, 'Vous ne pouvez pas vous bloquer vous-même');
    await rateLimit(`block:${u.id}`, 60, 60);
    await db().query(`insert into user_blocks (id, blocker_id, blocked_id) values ($1,$2,$3) on conflict do nothing`, [newId('bl'), u.id, r!.user_id]);
    return { blocked: true, name: shortName(r!.name ?? '') };
  };

  return [
    ['POST', '/posts', createPost],
    ['DELETE', '/posts/:id', deletePost],
    ['GET', '/organizers/:id/posts', orgPosts],
    ['GET', '/stories', myStories],
    ['GET', '/events/:id/stories', eventStories],
    ['GET', '/organizers/:id/stories', orgStories],
    ['POST', '/stories/:id/view', viewStory],
    ['POST', '/posts/:id/like', like(true)],
    ['DELETE', '/posts/:id/like', like(false)],
    ['GET', '/posts/:id/comments', listPostComments],
    ['POST', '/posts/:id/comments', addPostComment],
    ['DELETE', '/post-comments/:id', deletePostComment],
    ['POST', '/post-comments/:id/like', likePostComment(true)],
    ['DELETE', '/post-comments/:id/like', likePostComment(false)],
    ['POST', '/post-comments/:id/block', blockPostCommenter],
  ];
}

/** Supprime les stories expirées depuis plus d'un jour (et leurs médias). */
export async function sweepStories(): Promise<number> {
  const old = await all<{ id: string }>(`select id from posts where kind = 'story' and expires_at < now() - interval '1 day' limit 200`);
  for (const r of old) await removePost(r.id);
  return old.length;
}
