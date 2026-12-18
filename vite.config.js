import { defineConfig } from 'vite'
import path from 'path'
import fs from 'fs'

// HTTPS when there is a self-signed pair to serve with: this folder's own certs/, else hyg's beside it
// (the browser has already been told to accept that one for localhost). Without either, plain http.
const certDir = ['certs', '../hyg/certs'].map(d => path.resolve(__dirname, d)).find(d => fs.existsSync(path.join(d, 'key.pem')) && fs.existsSync(path.join(d, 'certificate.pem')))
const https = certDir ? { key: fs.readFileSync(path.join(certDir, 'key.pem')), cert: fs.readFileSync(path.join(certDir, 'certificate.pem')) } : undefined

// This folder has no page at its root (the pages are in dev/), so `/` and `/dev/` answered 404.
// They list the dev pages instead, herder first.
const devIndex = {
  name: 'dev-index',
  configureServer (server) {
    server.middlewares.use((req, res, next) => {
      const url = (req.url || '').split('?')[0]
      if (url !== '/' && url !== '/dev' && url !== '/dev/') return next()
      const pages = fs.readdirSync(path.resolve(__dirname, 'dev')).filter(f => f.endsWith('.html')).sort((a, b) => (b === 'herder.html') - (a === 'herder.html') || a.localeCompare(b))
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(`<!doctype html><meta charset="utf-8"><title>hyv dev pages</title><body style="background:#111;color:#ccc;font:14px monospace;margin:24px"><h3>hyv dev pages</h3>${pages.map(f => `<div><a style="color:#6cf" href="/dev/${f}">${f}</a></div>`).join('')}</body>`)
    })
  },
}

export default defineConfig({
  plugins: [devIndex],
  define: {
    'global': 'globalThis',
  },
  // the timeline of time series strips (~/hydrastuff/strips): its own folder beside this one, no package install.
  // dev/herder.html edits gesture macros on it.
  resolve: { alias: {
    strips: path.resolve(__dirname, '../strips/src/index.js'),
    // CaptAgent's capture engine (~/audio/captagent): the Herder page records its own canvas with it (TAKE)
    captagent: path.resolve(__dirname, '../../audio/captagent/lib'),
  } },
  server: {
    fs: { allow: ['..'] },
    https,
    port: 8000,
    open: '/dev/test-webgl.html',
  },
  build: {
    lib: {
      entry: './src/hydra-synth.js',
      name: 'Hydra',
      fileName: 'hydra-synth',
      formats: ['es', 'umd']
    },
    rollupOptions: {
      external: ['regl'],
      output: {
        globals: {
          regl: 'createREGL'
        }
      }
    }
  }
})
