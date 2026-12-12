import { defineConfig } from 'vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import type { Plugin } from 'vite'
import tailwindcss from '@tailwindcss/vite'
import path from 'path'
import fs from 'fs'
import { fileURLToPath } from 'url'

// Read version from backend app/__init__.py:__version__ (single source of truth)
const versionPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../backend/app/__init__.py')
const versionContent = fs.readFileSync(versionPath, 'utf-8')
const versionMatch = versionContent.match(/__version__\s*=\s*"(.+?)"/)
const APP_VERSION = versionMatch ? versionMatch[1] : 'dev'

const root = path.dirname(fileURLToPath(import.meta.url))

// React Compiler (automatic memoization) for the v2 app only: the current
// interface keeps building exactly as before while it is still in service.
const v2Compiler = reactCompilerPreset()
v2Compiler.rolldown.filter = { ...v2Compiler.rolldown.filter, id: /[\\/]src[\\/]v2[\\/]/ }

// Engram v2 is a second app beside the current one, served under /v2. The dev
// server's SPA fallback only knows the root index.html, so send v2's client
// routes (/v2, /v2/review/12) to v2's page; files keep their own paths.
const v2DevFallback: Plugin = {
    name: 'engram-v2-dev-fallback',
    configureServer(server) {
        server.middlewares.use((req, _res, next) => {
            const url = req.url ?? ''
            const pathname = url.split('?')[0]
            if ((pathname === '/v2' || pathname.startsWith('/v2/')) && !path.extname(pathname)) {
                req.url = '/v2/index.html'
            }
            next()
        })
    },
}

// https://vitejs.dev/config/
export default defineConfig({
    plugins: [
        react(),
        babel({ presets: [v2Compiler] }),
        tailwindcss(),
        v2DevFallback,
    ],
    build: {
        rolldownOptions: {
            input: {
                main: path.resolve(root, 'index.html'),
                v2: path.resolve(root, 'v2/index.html'),
            },
        },
    },
    define: {
        __APP_VERSION__: JSON.stringify(APP_VERSION),
    },
    resolve: {
        alias: {
            '@': path.resolve(path.dirname(fileURLToPath(import.meta.url)), './src'),
        },
    },
    server: {
        port: parseInt(process.env.VITE_PORT || '5173', 10),
        proxy: {
            '/api': {
                target: `http://localhost:${process.env.VITE_BACKEND_PORT || '8000'}`,
                changeOrigin: true,
            },
            '/ws': {
                target: `ws://localhost:${process.env.VITE_BACKEND_PORT || '8000'}`,
                changeOrigin: true,
                ws: true,
                rewrite: (path) => path,
            },
        },
    },
})
