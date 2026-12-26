import { DEMO, http } from './api';
import type { EventItem } from '@/types';
import type { MediaIn, PostMedia } from './social';

/** Vie de la communauté : fil, photos, « Je participe », liste d'attente, signalements, blocages (pas en démonstration : aucun serveur). */
export const communityAvailable = !DEMO;

export interface Person { name: string; avatarUrl?: string }
export interface GoingState { count: number; me: boolean; people: Person[] }
export const getGoing = (eventId: string) => http<GoingState>(`/events/${encodeURIComponent(eventId)}/going`);
export const setGoing = (eventId: string, on: boolean) => http<GoingState>(`/events/${encodeURIComponent(eventId)}/going`, { method: on ? 'POST' : 'DELETE', ...(on ? { body: '{}' } : {}) });

export interface EventPhoto { id: string; eventId: string; url: string; caption?: string; createdAt: string; author: Person; mine: boolean; canDelete: boolean }
export interface PhotoList { total: number; hasMore: boolean; canAdd: boolean; ended: boolean; items: EventPhoto[] }
export const listPhotos = (eventId: string, before?: string) => http<PhotoList>(`/events/${encodeURIComponent(eventId)}/photos${before ? `?before=${encodeURIComponent(before)}` : ''}`);
export const deletePhoto = (id: string) => http<null>(`/photos/${encodeURIComponent(id)}`, { method: 'DELETE' });
export async function addPhoto(eventId: string, blob: Blob, name: string, caption?: string): Promise<EventPhoto> {
  const data = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(new Error('Lecture impossible'));
    r.readAsDataURL(blob);
  });
  return http<EventPhoto>(`/events/${encodeURIComponent(eventId)}/photos`, { method: 'POST', body: JSON.stringify({ data, name, caption }) });
}

export interface WaitEntry { ticketTypeId: string; qty: number }
export const myWaitlist = (eventId: string) => http<WaitEntry[]>(`/events/${encodeURIComponent(eventId)}/waitlist`);
export const joinWaitlist = (eventId: string, ticketTypeId: string, qty = 1) => http<WaitEntry & { position: number }>(`/events/${encodeURIComponent(eventId)}/waitlist`, { method: 'POST', body: JSON.stringify({ ticketTypeId, qty }) });
export const leaveWaitlist = (eventId: string, ticketTypeId: string) => http<null>(`/events/${encodeURIComponent(eventId)}/waitlist?ticketTypeId=${encodeURIComponent(ticketTypeId)}`, { method: 'DELETE' });

export type ReportKind = 'comment' | 'photo' | 'message' | 'post' | 'pcomment' | 'live';
export const REPORT_REASONS = ['spam', 'abuse', 'inappropriate', 'scam', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];
export const reportContent = (kind: ReportKind, targetId: string, reason: ReportReason, note?: string) =>
  http<{ reported: boolean }>('/reports/content', { method: 'POST', body: JSON.stringify({ kind, targetId, reason, note }) });
export const blockAuthor = (kind: 'comment' | 'photo', id: string) => http<{ blocked: boolean; name: string }>(`/${kind === 'comment' ? 'comments' : 'photos'}/${encodeURIComponent(id)}/block`, { method: 'POST', body: '{}' });
export const myBlocks = () => http<{ id: string; name: string; avatarUrl?: string }[]>('/me/blocks');
export const unblock = (id: string) => http<null>(`/me/blocks/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const blockConversationUser = (conversationId: string, on: boolean) => http<{ blocked: boolean }>(`/org/conversations/${encodeURIComponent(conversationId)}/block`, { method: 'POST', body: JSON.stringify({ on }) });

export interface AdminContentReport { id: string; kind: ReportKind; targetId: string; reason: ReportReason; note?: string; status: 'open' | 'removed' | 'dismissed'; createdAt: string; reporter: string; reports: number; snapshot: Record<string, unknown> }
export const adminContentReports = (status: 'open' | 'removed' | 'dismissed' = 'open') => http<AdminContentReport[]>(`/admin/content-reports?status=${status}`);
export const decideContentReport = (id: string, action: 'remove' | 'dismiss') => http<null>(`/admin/content-reports/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ action }) });

/** Publication d'une organisation (fil d'actualité). */
export interface FeedPost {
  id: string; body: string; style: string; createdAt: string; media: PostMedia[];
  likes: number; liked: boolean; commentCount: number;
  author: { name: string; avatarUrl?: string; isOrganizer: boolean; verified: boolean; orgSlug?: string };
  event?: { id: string; slug: string; title: string };
  mine: boolean; canDelete: boolean;
  kind?: 'post' | 'story'; expiresAt?: string;
}
export interface PostComment { id: string; postId: string; parentId?: string | null; body: string; createdAt: string; media: PostMedia[]; likes: number; liked: boolean; author: { name: string; avatarUrl?: string; isOrganizer: boolean }; mine: boolean; canDelete: boolean; replies?: PostComment[] }
export const createPost = (body: string, style: string, media: MediaIn[], story = false, eventId?: string, post = false) =>
  http<FeedPost>('/posts', { method: 'POST', body: JSON.stringify({ body, style, media: media.length ? media : undefined, story: story || undefined, post: (story && post) || undefined, eventId }) });
export const deletePost = (id: string) => http<null>(`/posts/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const likePost = (id: string, on: boolean) => http<{ liked: boolean; likes: number }>(`/posts/${encodeURIComponent(id)}/like`, { method: on ? 'POST' : 'DELETE', ...(on ? { body: '{}' } : {}) });
export const listPostComments = (id: string, before?: string) =>
  http<{ total: number; hasMore: boolean; items: PostComment[] }>(`/posts/${encodeURIComponent(id)}/comments${before ? `?before=${encodeURIComponent(before)}` : ''}`);
export const addPostComment = (id: string, body: string, media: MediaIn[], parentId?: string) =>
  http<PostComment>(`/posts/${encodeURIComponent(id)}/comments`, { method: 'POST', body: JSON.stringify({ body, parentId, media: media.length ? media : undefined }) });
export const likePostComment = (id: string, on: boolean) => http<{ liked: boolean; likes: number }>(`/post-comments/${encodeURIComponent(id)}/like`, { method: on ? 'POST' : 'DELETE', ...(on ? { body: '{}' } : {}) });
export const deletePostComment = (id: string) => http<null>(`/post-comments/${encodeURIComponent(id)}`, { method: 'DELETE' });

export type FeedItem =
  | { type: 'post'; at: string; post: FeedPost }
  | { type: 'event'; at: string; event: EventItem }
  | { type: 'photos'; at: string; event: { id: string; slug: string; title: string }; count: number; thumbs: string[] };
export const getFeed = (before?: string) => http<{ items: FeedItem[]; hasMore: boolean }>(`/me/feed${before ? `?before=${encodeURIComponent(before)}` : ''}`);

/** Stories : publications des organisations visibles 24 h, regroupées par organisation (non vues d'abord). */
export interface StoryGroup { org: { id: string; name: string; logo?: string; slug?: string; verified: boolean }; items: FeedPost[]; seen: boolean; latest: string }
export const getStories = () => http<{ groups: StoryGroup[] }>('/stories').then((d) => d.groups);
/** Publications d'un organisateur (page de profil) ; « videos » : seulement celles avec une vidéo (onglet Reels). */
export const getOrgPosts = (orgId: string, videos = false, before?: string) =>
  http<{ items: FeedPost[]; hasMore: boolean }>(`/organizers/${encodeURIComponent(orgId)}/posts?${new URLSearchParams({ ...(videos ? { video: '1' } : {}), ...(before ? { before } : {}) })}`);
export const getOrgStories = (orgId: string) => http<{ groups: StoryGroup[] }>(`/organizers/${encodeURIComponent(orgId)}/stories`).then((d) => d.groups);
export const markStorySeen = (id: string) => http<null>(`/stories/${encodeURIComponent(id)}/view`, { method: 'POST', body: '{}' });
/** Badge de fidélité « Fidèle » : 5 événements, 3 mois renouvelable. */
export interface Loyalty { gift: { available: boolean; maxHTG: number; nextAt: string | null }; needed: number; count: number; active: boolean; until: string | null; daysLeft: number | null; remaining: number }
export const getLoyalty = () => http<Loyalty>('/me/loyalty');

/** Parrainage : lien personnel ; 3 invités qui ont payé = 1 000 HTG de crédit, 10 = 5 000 HTG au total. */
export interface ReferralState { code: string; invited: number; paid: number; referredBy: boolean; credit: number; tiers: { n: number; total: number }[]; minHTG: number }
export const getReferral = () => http<ReferralState>('/me/referral');
export const claimReferral = (code: string) => http<ReferralState>('/me/referral/claim', { method: 'POST', body: JSON.stringify({ code }) });

/** Rapport après événement (organisation). */
export interface EventReport {
  event: { id: string; slug: string; title: string; start: string; end: string; status: string; currency: string };
  ended: boolean;
  sales: { orders: number; tickets: number; gross: number; discounts: number; refundedOrders: number; viaPromo: number; viaAmbassador: number; byType: { id: string; name: string; sold: number; quota: number; price: number }[]; daily: { date: string; tickets: number }[]; buyers: number; returningBuyers: number };
  attendance: { tickets: number; entered: number; noShow: number; rate: number; firstEntry: string | null; lastEntry: string | null; peakAt: string | null; peakCount: number; offlineEntries: number; duplicates: number; series: { at: string; n: number }[] };
  community: { rating: number | null; ratings: number; comments: number; photos: number; views: number };
}
export const getEventReport = (id: string) => http<EventReport>(`/org/events/${encodeURIComponent(id)}/report`);

/** Détection de fraude à la carte (administration). */
export interface FraudSignal { id: string; orderId: string | null; userId: string; name: string; email: string; amountHTG: number; score: number; level: 'medium' | 'high'; reasons: string[]; blocked: boolean; reviewed: boolean; createdAt: string }
export const adminFraud = (all = false) => http<FraudSignal[]>(`/admin/fraud${all ? '?all=1' : ''}`);
export const reviewFraud = (id: string) => http<null>(`/admin/fraud/${encodeURIComponent(id)}/review`, { method: 'POST', body: '{}' });
export const getEventStories = (eventId: string) => http<{ groups: StoryGroup[] }>(`/events/${encodeURIComponent(eventId)}/stories`).then((d) => d.groups);
/** Billet offert du badge Fidèle (payé par EVENT509) : un par période de 3 mois, jusqu'à 2 500 HTG. */
export const claimLoyaltyGift = (eventId: string, ticketTypeId: string) => http<{ orderId: string; ticketId: string; link: string }>('/me/loyalty/gift', { method: 'POST', body: JSON.stringify({ eventId, ticketTypeId }) });
export const getCredit = () => http<{ balance: number }>('/me/credit').then((d) => d.balance);
