import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

const shelfPath = '/api/v1/showcase/shelf'
const chatPath = '/api/v1/showcase/chat'
const statusPath = chatPath + '/status'
const backendPath = /^\/(?:api|mcp|files)(?:\/|$)/
const methods = new Map([[shelfPath, 'GET'], [chatPath, 'POST'], [statusPath, 'GET']])
const exact = (path: string) => '^' + path + '(?:\\?|$)'
const agentTarget = process.env.SHOWCASE_AGENT_TARGET || 'http://localhost:8790'

export default defineConfig({
  plugins: [
    vue(),
    {
      name: 'showcase-api',
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          const path = request.url?.split('?', 1)[0] ?? ''
          const method = methods.get(path)
          if (method) {
            if (request.method === method) return next()
            return response.writeHead(405, { Allow: method }).end()
          }
          if (backendPath.test(path)) return response.writeHead(404).end()
          next()
        })
      },
    },
  ],
  server: {
    port: 5174,
    strictPort: true,
    proxy: {
      [exact(shelfPath)]: { target: process.env.SHOWCASE_API_TARGET || 'http://localhost:8080' },
      [exact(chatPath)]: { target: agentTarget, rewrite: path => path.slice('/api/v1/showcase'.length) },
      [exact(statusPath)]: {
        target: agentTarget,
        rewrite: path => path.slice('/api/v1/showcase'.length),
        configure: proxy => {
          proxy.on('error', (_error, _request, response) => {
            if ('writeHead' in response && !response.headersSent) {
              response.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
              response.end(JSON.stringify({ ready: false, reason: '展示助手暂时不可用。' }))
            }
          })
        },
      },
    },
  },
})
