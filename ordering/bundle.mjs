import { build } from 'esbuild'
import { copyFile, mkdir } from 'node:fs/promises'
await mkdir('bundle', { recursive: true })
await build({
  entryPoints: ['server/index.ts'], outfile: 'bundle/service.mjs',
  target: 'node24', bundle: true, platform: 'node', format: 'esm',
  mainFields: ['module', 'main'], minify: true, legalComments: 'eof',
  banner: { js: 'import {createRequire as req} from "node:module";const require=req(import.meta.url);' }
})
await copyFile('node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', 'bundle/pdf.worker.mjs')
