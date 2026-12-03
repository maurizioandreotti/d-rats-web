import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

// Must match src/engine/tiles.ts. It is repeated here instead of imported because
// tsconfig.node.json uses nodenext resolution, which needs an explicit extension for
// a relative import in a config file; src/engine/tile-cache.test.ts asserts the cache
// name stays 'map-tiles' so the two cannot drift silently.
const TILE_CACHE_NAME = 'map-tiles'
const TILE_HOSTS = ['tile.openstreetmap.org', 'tile.opentopomap.org', 'server.arcgisonline.com']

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
            // Every layer the picker offers, not only OSM: the Map panel writes the
            // offline area into the same cache with cache.put, so the route and the
            // panel have to agree on the cache name or a tile cached on purpose is
            // not the tile an offline page can read back.
            urlPattern: ({ url }) => TILE_HOSTS.includes(url.hostname),
            handler: 'CacheFirst',
            method: 'GET',
            options: {
              cacheName: TILE_CACHE_NAME,
              // A pre-cached area is far larger than what a session happens to
              // browse, so the LRU limit has to cover an area at useful zooms.
              // TILE_CACHE_MAX_TILES in the panel caps one area at 10000 tiles;
              // 12000 gives that room plus the tiles an operator walks through.
              expiration: { maxEntries: 12000, maxAgeSeconds: 30 * 24 * 60 * 60 },
            },
          },
        ],
      },
    }),
  ],
})
