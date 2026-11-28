import QRCode from 'qrcode';
import type { EventItem, IssuedTicket } from '../../src/types.js';

/**
 * Envoi d'emails par Resend (https://resend.com). Réglages à définir dans Vercel :
 *   RESEND_API_KEY  clé d'API Resend
 *   MAIL_FROM       expéditeur, par exemple « Event509 <billets@votre-domaine.com> » (domaine vérifié chez Resend)
 * Tant qu'ils ne sont pas définis, rien n'est envoyé : la commande reste valable et le billet reste
 * consultable par le lien de la page de confirmation.
 */
export const mailConfigured = () => !!process.env.RESEND_API_KEY && !!process.env.MAIL_FROM;

/** Adresse publique du site (liens des emails). */
export function siteUrl() {
  const s = process.env.SITE_URL || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : '');
  return s.replace(/\/$/, '');
}

const esc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

interface Attachment {
  filename: string;
  content: string; // base64
}

async function send(to: string, subject: string, html: string, attachments: Attachment[] = []): Promise<boolean> {
  if (!mailConfigured()) return false;
  try {
    const res = await fetch(process.env.RESEND_API_URL || 'https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.MAIL_FROM, to: [to], subject, html, attachments }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.error('[mail] refus du fournisseur', res.status, await res.text().catch(() => ''));
    return res.ok;
  } catch (e) {
    console.error('[mail] échec', e);
    return false;
  }
}

export type MailLang = 'fr' | 'en' | 'es';

/** Date d'événement écrite sans fuseau (heure locale d'Haïti) : on garde l'heure telle qu'elle est écrite. */
function when(iso: string, lang: MailLang) {
  const d = new Date(iso.length === 16 ? `${iso}:00Z` : `${iso}Z`.replace('ZZ', 'Z'));
  return d.toLocaleString(lang === 'en' ? 'en-US' : lang === 'es' ? 'es-419' : 'fr-FR', { dateStyle: 'full', timeStyle: 'short', timeZone: 'UTC' });
}

const T = {
  fr: {
    subject: (e: string) => `Vos billets pour ${e}`,
    hello: (n: string) => `Bonjour ${n},`,
    intro: 'Merci pour votre achat ! Voici vos billets. Chaque billet a un QR code unique, joint à cet email en image : présentez-le à l’entrée, depuis votre téléphone ou imprimé.',
    ticket: 'Billet', seat: 'Place', code: 'Code',
    button: 'Voir mes billets',
    warn: 'Ne partagez pas vos QR codes : chaque billet n’est valable qu’une seule fois, pour la première personne qui le présente.',
    footer: 'Cet email a été envoyé par Event509 parce qu’une commande a été passée avec cette adresse.',
  },
  en: {
    subject: (e: string) => `Your tickets for ${e}`,
    hello: (n: string) => `Hello ${n},`,
    intro: 'Thank you for your purchase! Here are your tickets. Each ticket has a unique QR code, attached to this email as an image: show it at the entrance, on your phone or printed.',
    ticket: 'Ticket', seat: 'Seat', code: 'Code',
    button: 'View my tickets',
    warn: 'Do not share your QR codes: each ticket is valid only once, for the first person who shows it.',
    footer: 'This email was sent by Event509 because an order was placed with this address.',
  },
  es: {
    subject: (e: string) => `Tus boletos para ${e}`,
    hello: (n: string) => `Hola ${n}:`,
    intro: '¡Gracias por tu compra! Aquí están tus boletos. Cada boleto tiene un código QR único, adjunto a este correo como imagen: preséntalo en la entrada, desde tu teléfono o impreso.',
    ticket: 'Boleto', seat: 'Asiento', code: 'Código',
    button: 'Ver mis boletos',
    warn: 'No compartas tus códigos QR: cada boleto es válido una sola vez, para la primera persona que lo presente.',
    footer: 'Este correo fue enviado por Event509 porque se hizo un pedido con esta dirección.',
  },
};

/** Email des billets : récapitulatif, lien vers la page des billets, et un QR code unique par billet en pièce jointe. */
export async function sendTicketsEmail(opts: { to: string; name: string; lang: MailLang; event: EventItem; tickets: IssuedTicket[]; orderId: string; accessKey: string }): Promise<boolean> {
  if (!mailConfigured()) return false;
  const { to, name, lang, event, tickets, orderId, accessKey } = opts;
  const tx = T[lang];
  const link = `${siteUrl()}/commande/${encodeURIComponent(orderId)}?k=${encodeURIComponent(accessKey)}`;
  const attachments: Attachment[] = [];
  const rows: string[] = [];
  // QR dynamique : le QR change toutes les 30 secondes, il ne peut donc pas être joint en image (une image fixe serait refusée à l'entrée)
  const dyn = event.dynamicQr === true;
  const dynIntro = {
    fr: 'Merci pour votre achat ! Pour la sécurité de l’événement, votre QR code change toutes les 30 secondes : ouvrez votre billet avec le bouton ci-dessous (ou dans l’application) le jour J. Une capture d’écran ou une image imprimée ne sera pas acceptée.',
    en: 'Thank you for your purchase! For the event’s security, your QR code changes every 30 seconds: open your ticket with the button below (or in the app) on the day. A screenshot or a printout will not be accepted.',
    es: '¡Gracias por tu compra! Por la seguridad del evento, tu código QR cambia cada 30 segundos: abre tu boleto con el botón de abajo (o en la aplicación) el día del evento. No se aceptará una captura de pantalla ni una impresión.',
  }[lang];
  for (const [i, t] of tickets.entries()) {
    if (!dyn) {
      const png = await QRCode.toBuffer(t.code, { type: 'png', margin: 2, width: 480, errorCorrectionLevel: 'M', color: { dark: '#0C0640', light: '#FFFFFF' } });
      attachments.push({ filename: `billet-${i + 1}-${t.code}.png`, content: png.toString('base64') });
    }
    const tt = event.tickets.find((x) => x.id === t.ticketTypeId)?.name ?? '';
    rows.push(
      `<tr><td style="padding:10px 0;border-top:1px solid #E6E9F2"><b>${tx.ticket} ${i + 1}</b>${tt ? ` · ${esc(tt)}` : ''}${t.seat ? ` · ${tx.seat} ${esc(t.seat)}` : ''}<br><span style="font-family:monospace;color:#4A5573">${tx.code} ${esc(t.code)}</span></td></tr>`,
    );
  }
  const place = event.venue ? `${event.venue.name}${event.venue.city ? `, ${event.venue.city}` : ''}` : event.online?.platform ?? '';
  const html = `<!doctype html><html><body style="margin:0;background:#F2F2FA;font-family:Arial,Helvetica,sans-serif;color:#0C0640">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:20px;overflow:hidden">
<tr><td style="background:#0C0640;color:#fff;padding:22px 28px;font-size:20px;font-weight:bold">Event<span style="color:#9C97FF">509</span></td></tr>
<tr><td style="padding:28px">
<p style="margin:0 0 12px">${tx.hello(esc(name))}</p>
<p style="margin:0 0 18px;line-height:1.5">${dyn ? dynIntro : tx.intro}</p>
<p style="margin:0 0 4px;font-size:20px;font-weight:bold">${esc(event.title)}</p>
<p style="margin:0 0 18px;color:#4A5573">${esc(when(event.start, lang))}${place ? `<br>${esc(place)}` : ''}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows.join('')}</table>
<p style="margin:24px 0"><a href="${esc(link)}" style="background:#1509F3;color:#fff;text-decoration:none;padding:14px 26px;border-radius:999px;font-weight:bold;display:inline-block">${tx.button}</a></p>
<p style="margin:0;color:#4A5573;font-size:13px;line-height:1.5">${tx.warn}</p>
</td></tr>
<tr><td style="padding:16px 28px;background:#F2F2FA;color:#6E7689;font-size:12px">${tx.footer}</td></tr>
</table></td></tr></table></body></html>`;
  return send(to, tx.subject(event.title), html, attachments);
}

/** Email d'information simple (suppression de commande ou d'événement…). Sans réglage Resend, rien n'est envoyé. */
export async function sendNoticeEmail(to: string, subject: string, title: string, lines: string[]): Promise<boolean> {
  if (!mailConfigured()) return false;
  const html = `<!doctype html><html><body style="margin:0;background:#F2F2FA;font-family:Arial,Helvetica,sans-serif;color:#0C0640">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:20px;overflow:hidden">
<tr><td style="background:#0C0640;color:#fff;padding:22px 28px;font-size:20px;font-weight:bold">Event<span style="color:#9C97FF">509</span></td></tr>
<tr><td style="padding:28px">
<p style="margin:0 0 14px;font-size:20px;font-weight:bold">${esc(title)}</p>
${lines.map((l) => `<p style="margin:0 0 10px;line-height:1.5">${esc(l)}</p>`).join('')}
</td></tr>
<tr><td style="padding:16px 28px;background:#F2F2FA;color:#6E7689;font-size:12px">Cet email a été envoyé par Event509.</td></tr>
</table></td></tr></table></body></html>`;
  return send(to, subject, html);
}

/**
 * Campagne d'un organisateur à ses acheteurs consentants. Chaque email porte le nom de l'organisateur et un lien de
 * désinscription personnel : on n'envoie jamais sans lui.
 */
export async function sendCampaignEmail(to: string, opts: { organizer: string; subject: string; body: string; unsubscribeUrl: string }): Promise<boolean> {
  if (!mailConfigured()) return false;
  const paras = opts.body.split(/\n{2,}/).map((p) => `<p style="margin:0 0 12px;line-height:1.55">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
  const html = `<!doctype html><html><body style="margin:0;background:#F2F2FA;font-family:Arial,Helvetica,sans-serif;color:#0C0640">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:20px;overflow:hidden">
<tr><td style="background:#0C0640;color:#fff;padding:22px 28px;font-size:20px;font-weight:bold">${esc(opts.organizer)}</td></tr>
<tr><td style="padding:28px">${paras}</td></tr>
<tr><td style="padding:16px 28px;background:#F2F2FA;color:#6E7689;font-size:12px">Vous recevez ce message car vous avez accepté de recevoir les actualités de ${esc(opts.organizer)} lors de votre achat sur Event509.<br><a href="${esc(opts.unsubscribeUrl)}" style="color:#1A50DB">Se désinscrire</a></td></tr>
</table></td></tr></table></body></html>`;
  // En-têtes de désinscription en un clic, pour les messageries qui les affichent
  return sendWithHeaders(to, opts.subject, html, { 'List-Unsubscribe': `<${opts.unsubscribeUrl}>` });
}

async function sendWithHeaders(to: string, subject: string, html: string, headers: Record<string, string>): Promise<boolean> {
  if (!mailConfigured()) return false;
  try {
    const res = await fetch(process.env.RESEND_API_URL || 'https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.MAIL_FROM, to: [to], subject, html, headers }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.error('[mail] refus du fournisseur', res.status, await res.text().catch(() => ''));
    return res.ok;
  } catch (e) {
    console.error('[mail] échec', e);
    return false;
  }
}

/** Email de confirmation d'adresse : un lien à usage unique (valable 7 jours) vers le site. */
export async function sendVerifyEmail(to: string, name: string, link: string): Promise<boolean> {
  if (!mailConfigured()) return false;
  const html = `<!doctype html><html><body style="margin:0;background:#F2F2FA;font-family:Arial,Helvetica,sans-serif;color:#0C0640">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:20px;overflow:hidden">
<tr><td style="background:#0C0640;color:#fff;padding:22px 28px;font-size:20px;font-weight:bold">Event<span style="color:#9C97FF">509</span></td></tr>
<tr><td style="padding:28px">
<p style="margin:0 0 12px">Bonjour ${esc(name)},</p>
<p style="margin:0 0 18px;line-height:1.5">Confirmez votre adresse email pour publier vos événements et demander vos versements.</p>
<p style="margin:24px 0"><a href="${esc(link)}" style="background:#1509F3;color:#fff;text-decoration:none;padding:14px 26px;border-radius:999px;font-weight:bold;display:inline-block">Confirmer mon adresse</a></p>
<p style="margin:0;color:#4A5573;font-size:13px;line-height:1.5">Ce lien est valable 7 jours. Si vous n'avez pas créé de compte Event509, ignorez cet email.</p>
</td></tr>
<tr><td style="padding:16px 28px;background:#F2F2FA;color:#6E7689;font-size:12px">Cet email a été envoyé par Event509.</td></tr>
</table></td></tr></table></body></html>`;
  return send(to, 'Confirmez votre adresse email', html);
}
