import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  base: '/d-rats-web/',
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg'],
      manifestFilename: 'manifest.json',
      manifest: {
        name: 'D-RATS Web',
        short_name: 'D-RATS',
        description: 'Browser-based D-RATS PWA for emergency ham radio communication',
        theme_color: '#1a1a2e',
        background_color: '#1a1a2e',
        display: 'standalone',
        orientation: 'any',
        icons: [
          {
            src: '/d-rats-web/favicon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any maskable',
          },
        ],
      },
      workbox: {
        // index.html is deliberately not in the precache: a cached copy of the
        // document is what makes a plain reload run a different build than the
        // one deployed, which is what the two test machines were doing. Assets
        // are content-hashed, so caching them is safe; the document must come
        // from the network when reachable and only fall back to the cache
        // offline, which is what NetworkFirst does.
        globPatterns: ['**/*.{js,css,svg,png,ico,json}'],
        runtimeCaching: [
          {
            urlPattern: ({ url }) => url.pathname === '/d-rats-web/' || url.pathname === '/d-rats-web/index.html',
            handler: 'NetworkFirst',
            method: 'GET',
            options: {
              cacheName: 'document',
              networkTimeoutSeconds: 5,
              expiration: { maxEntries: 5, maxAgeSeconds: 7 * 24 * 60 * 60 },
            },
          },
          {
            urlPattern: /^https:\/\/tile\.openstreetmap\.org\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'map-tiles',
              expiration: { maxEntries: 500, maxAgeSeconds: 30 * 24 * 60 * 60 },
            },
          },
        ],
      },
    }),
  ],
})
