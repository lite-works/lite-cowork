import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [react(), VitePWA({
    registerType: 'autoUpdate',
    includeAssets: ['lite-cowork-icon.png'],
    manifest: {
      name: 'Lite Cowork', short_name: 'Lite Cowork', description: 'A calm workspace for your everyday work.',
      theme_color: '#f5f4f0', background_color: '#f5f4f0', display: 'standalone', start_url: '/',
      icons: [{ src: '/lite-cowork-icon.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }]
    },
    workbox: { navigateFallback: 'index.html', globPatterns: ['**/*.{js,css,html,svg,woff2}'], navigateFallbackDenylist: [/^\/api\//] }
  })],
  server: { host: '127.0.0.1' }
});
