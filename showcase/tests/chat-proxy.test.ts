import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const config = readFileSync(new URL('../nginx.conf', import.meta.url), 'utf8')

function location(path: string) {
  const start = config.indexOf('    location = ' + path + ' {')
  assert.notEqual(start, -1, path)
  return config.slice(start, config.indexOf('\n    }', start))
}

// 任务单 02：展示入口只暴露规定的两个对话路由。
test('nginx 仅代理 POST 对话和 GET 状态，对话体积受限，MCP 保持 404', () => {
  const chat = location('/api/v1/showcase/chat')
  const status = location('/api/v1/showcase/chat/status')
  assert.match(chat, /\$request_method != POST\)\s*{\s*return 405/)
  assert.match(chat, /\$http_sec_fetch_site\s*=\s*cross-site\)\s*{\s*return 403/)
  assert.match(chat, /client_max_body_size 16k;/)
  assert.match(chat, /proxy_read_timeout (?:6[1-9]|[7-9]\d|[1-9]\d{2,})s;/)
  assert.match(chat, /resolver 127\.0\.0\.11/)
  assert.match(chat, /proxy_pass [^;]+\/chat(?:\$|;)/)
  assert.match(status, /\$request_method != GET\)\s*{\s*return 405/)
  assert.match(status, /error_page 502 504 =503/)
  assert.match(status, /proxy_pass [^;]+\/chat\/status(?:\$|;)/)
  assert.match(config, /location ~ \^\/\(api\|mcp\|files\)\(\/\|\$\)\s*{\s*return 404;/)
})


test('Compose 为助手与展示页使用同一个库选择器', () => {
  const compose = readFileSync(new URL('../../docker-compose.yml', import.meta.url), 'utf8')
  const agent = compose.slice(compose.indexOf('  showcase-agent:'), compose.indexOf('\n  app:'))
  assert.match(agent, /RELIQUARY_SHOWCASE_LIBRARY: \$\{RELIQUARY_SHOWCASE_LIBRARY:-\}/)
  assert.doesNotMatch(agent, /RELIQUARY_SHOWCASE_DEFAULT_LIBRARY/)
  assert.match(compose, /- RELIQUARY_SHOWCASE_LIBRARY=\$\{RELIQUARY_SHOWCASE_LIBRARY:-\}/)
})
