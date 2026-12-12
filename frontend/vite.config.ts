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

// React Compiler (automatic memoization) for the v2 app only: the old
// interface keeps building exactly as before while it is still in service.
const v2Compiler = reactCompilerPreset()
v2Compiler.rolldown.filter = { ...v2Compiler.rolldown.filter, id: /[\\/]src[\\/]v2[\\/]/ }

// The interface (src/v2) is the root index.html. The old interface is a second
// app beside it, served under /v1. The dev server's SPA fallback only knows the
// root index.html, so send the old app's client routes (/v1, /v1/review/12) to
// its page; files keep their own paths. /v2 was the interface's first address:
// send it on to the same page at the root, as the backend does.
const under = (pathname: string, prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`)
const v1DevFallback: Plugin = {
    name: 'engram-v1-dev-fallback',
    configureServer(server) {
        server.middlewares.use((req, res, next) => {
            const url = req.url ?? ''
            const [pathname, query] = url.split('?')
            if (under(pathname, '/v2') && !path.extname(pathname)) {
                const moved = `/${pathname.slice('/v2'.length).replace(/^\/+/, '')}`
                res.statusCode = 307
                res.setHeader('Location', query ? `${moved}?${query}` : moved)
                res.end()
                return
            }
            if (under(pathname, '/v1') && !path.extname(pathname)) {
                req.url = '/v1/index.html'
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
        v1DevFallback,
    ],
    build: {
        rolldownOptions: {
            input: {
                main: path.resolve(root, 'index.html'),
                v1: path.resolve(root, 'v1/index.html'),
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
