import { defineConfig, type Plugin } from 'vite';
import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { fileURLToPath, URL } from 'node:url';

// Garde-fou : le site de production ne doit jamais tourner en mode démonstration (données fictives).
// Sans VITE_API_URL, l'interface se remplirait de faux événements, faux comptes et fausses commandes.
if (process.env.VERCEL_ENV === 'production' && !process.env.VITE_API_URL) {
  throw new Error('VITE_API_URL manque dans les variables de Vercel : le site de production ne doit jamais afficher de données de démonstration.');
}

/**
 * Aperçus de liens : les robots exigent une adresse ABSOLUE pour l'image. Remplace les adresses relatives de index.html par celles du
 * site (SITE_URL, sinon l'adresse de production de Vercel) ; en local, elles restent relatives.
 */
function absoluteSocialImage(): Plugin {
  const base = (process.env.SITE_URL || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : '')).replace(/\/$/, '');
  return {
    name: 'e509-absolute-social-image',
    transformIndexHtml(html) {
      if (!base) return html;
      // Accueil : « / » est servi par le fichier statique (un fichier l'emporte sur toute réécriture) : adresse canonique et données
      // structurées du site y sont donc écrites directement. Les autres pages posent la leur (useTitle) ou sont en « noindex ».
      const ld = JSON.stringify([{ '@context': 'https://schema.org', '@type': 'WebSite', name: 'Event509', url: `${base}/`, inLanguage: ['fr', 'en'] }, { '@context': 'https://schema.org', '@type': 'Organization', name: 'Event509', url: `${base}/`, logo: `${base}/icon-512.png` }]).replace(/</g, '\\u003c');
      html = html.replace('</head>', `    <link rel="canonical" href="${base}/" />\n    <script type="application/ld+json">${ld}</script>\n  </head>`);
      return html.replace(/(<meta (?:property="og:image"|name="twitter:image") content=")\/(og-default\.png")/g, `$1${base}/$2`);
    },
  };
}

/**
 * En local (« vite preview », tests e2e), applique EXACTEMENT les en-têtes de sécurité de vercel.json (CSP comprise), pour que les tests
 * de bout en bout détectent tout ce que la politique de sécurité bloquerait en production.
 */
function previewSecurityHeaders(): Plugin {
  const cfg = JSON.parse(readFileSync('vercel.json', 'utf8')) as { headers: { source: string; headers: { key: string; value: string }[] }[] };
  const strict = cfg.headers.find((h) => h.source === '/((?!widget/|direct/).*)');
  const widget = cfg.headers.find((h) => h.source === '/widget/(.*)');
  const direct = cfg.headers.find((h) => h.source === '/direct/(.*)');
  return {
    name: 'e509-preview-security-headers',
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        const rule = (req.url ?? '').startsWith('/widget/') ? widget : (req.url ?? '').startsWith('/direct/') ? direct : strict;
        for (const h of rule?.headers ?? []) res.setHeader(h.key, h.value);
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [
    absoluteSocialImage(),
    react(),
    previewSecurityHeaders(),
    // Cache hors ligne (sans installation PWA) : l'interface, les polices et
    // les images sont mises en cache ; les billets sont déjà stockés sur l'appareil.
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.png', 'apple-touch-icon.png', 'logo-mark.png', 'logo-full.png'],
      // Pas de manifeste web : sans lui, les navigateurs ne proposent pas d'« installer l'application » (PWA).
      // L'application proposée est uniquement l'APK (fenêtre du site, page /telecharger). Le cache hors ligne reste actif.
      manifest: false,
      workbox: {
        globPatterns: ['**/*.{js,css,html,png,svg,woff2}'],
        // Le moteur vidéo (600 Ko) n'est téléchargé que par les spectateurs d'un direct, jamais d'avance
        globIgnores: ['**/hls-*.js'],
        navigateFallback: '/index.html',
        // Les pages événement pré-rendues (aperçus de partage) restent servies telles quelles
        // /app/ : l'APK et sa fiche de version se téléchargent tels quels ; /.well-known/ : fichier des liens profonds
        // /widget/ : encadrable par d'autres sites, il doit toujours venir du réseau avec ses propres en-têtes (la copie du cache porterait ceux des pages ordinaires, qui interdisent l'encadrement)
        // /direct/ : page du direct, dont la politique de contenu autorise les serveurs vidéo (jamais les autres pages)
        navigateFallbackDenylist: [/^\/api\//, /^\/app\//, /^\/\.well-known\//, /^\/widget\//, /^\/direct\//],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        runtimeCaching: [
          {
            // Futures réponses de l'API : réseau d'abord, cache en secours hors ligne
            // Seulement le catalogue public : les données de compte ne sont jamais gardées dans le cache
            urlPattern: ({ url }) => url.pathname === '/api/bootstrap' || (url.pathname.startsWith('/api/events/') && !url.pathname.includes('/stream')),
            handler: 'NetworkFirst',
            options: { cacheName: 'api', networkTimeoutSeconds: 4, expiration: { maxEntries: 200, maxAgeSeconds: 7 * 24 * 3600 } },
          },
          {
            urlPattern: ({ request }) => request.destination === 'image',
            handler: 'StaleWhileRevalidate',
            options: { cacheName: 'images', expiration: { maxEntries: 150, maxAgeSeconds: 30 * 24 * 3600 } },
          },
        ],
      },
    }),
  ],
  // En local, /api est servi par scripts/api-dev.mjs
  server: { proxy: { '/api': 'http://localhost:8787' } },
  preview: { proxy: { '/api': 'http://localhost:8787' } },
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
});
