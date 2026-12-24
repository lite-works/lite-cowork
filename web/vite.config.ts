import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

const require = createRequire(import.meta.url);
const pdfjsCmapsDir = resolve(dirname(require.resolve('pdfjs-dist/build/pdf.mjs')), '..', 'cmaps');

function serveAndEmitPdfCmaps(): Plugin {
  return {
    name: 'serve-and-emit-pdfjs-cmaps',
    configureServer(server) {
      server.middlewares.use('/cmaps', (request, response) => {
        const resource = decodeURIComponent((request.url ?? '/').split('?', 1)[0]).replace(/^\/+/, '');
        if (!resource || resource.includes('/') || resource.includes('\\')) {
          response.statusCode = 404;
          response.end();
          return;
        }
        const file = resolve(pdfjsCmapsDir, resource);
        if (dirname(file) !== pdfjsCmapsDir) {
          response.statusCode = 404;
          response.end();
          return;
        }
        try {
          response.setHeader('Content-Type', 'application/octet-stream');
          response.end(readFileSync(file));
        } catch {
          response.statusCode = 404;
          response.end();
        }
      });
    },
    generateBundle(this: { emitFile: (file: { type: 'asset'; fileName: string; source: Uint8Array }) => void }) {
      for (const name of readdirSync(pdfjsCmapsDir).sort()) {
        this.emitFile({
          type: 'asset',
          fileName: `cmaps/${name}`,
          source: readFileSync(resolve(pdfjsCmapsDir, name)),
        });
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), serveAndEmitPdfCmaps(), VitePWA({
    registerType: 'autoUpdate',
    includeAssets: ['lite-cowork-icon.png'],
    manifest: {
      name: 'Lite Cowork', short_name: 'Lite Cowork', description: 'A calm workspace for your everyday work.',
      theme_color: '#f5f4f0', background_color: '#f5f4f0', display: 'standalone', start_url: '/',
      icons: [{ src: '/lite-cowork-icon.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }]
    },
    workbox: { navigateFallback: 'index.html', // The native host serves embedded viewers offline. Only cache the shell.
      globPatterns: ['index.html', 'lite-cowork-icon.png', 'assets/index-*.css'], navigateFallbackDenylist: [/^\/api\//] }
  })],
  server: { host: '127.0.0.1' }
});
