import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const config = readFileSync(new URL('../nginx.conf', import.meta.url), 'utf8')

function location(selector: string) {
  const start = config.indexOf('    location ' + selector + ' {')
  assert.notEqual(start, -1, selector)
  return config.slice(start, config.indexOf('\n    }', start))
}

// 任务单 02：展示入口只暴露规定的两个对话路由。
test('nginx 对话路由接受 POST 提问和 GET 状态查询', () => {
  const chat = location('= /api/v1/showcase/chat')
  const status = location('= /api/v1/showcase/chat/status')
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

// 任务单 06 / ADR 0031：展示读取经固定回环 Host，其他后端入口仍拒绝。
test('nginx 展示查询只放行约定的路径和方法', () => {
  const selector = '~ ^/api/v1/showcase/(shelf|overview|find|models/[A-Za-z0-9_-]+)$'
  const reads = location(selector)
  const query = location('= /api/v1/showcase/query')
  assert.match(reads, /\$request_method != GET\)\s*{\s*return 405/)
  assert.match(reads, /proxy_pass_request_body off;/)
  assert.match(query, /\$request_method != POST\)\s*{\s*return 405/)
  assert.match(query, /client_max_body_size 4k;/)
  assert.doesNotMatch(query, /proxy_pass_request_body off;/)
  for (const block of [reads, query]) {
    assert.match(block, /proxy_set_header Host 127\.0\.0\.1;/)
    assert.match(block, /resolver 127\.0\.0\.11/)
    assert.match(block, /set \$showcase_backend app:8080;/)
    assert.match(block, /proxy_pass http:\/\/\$showcase_backend\$uri\$is_args\$args;/)
  }
  assert.ok(config.indexOf('location ' + selector) < config.indexOf('location ~ ^/(api|mcp|files)'))
})

test('Compose 在后端配置展示库选择器', () => {
  const compose = readFileSync(new URL('../../docker-compose.yml', import.meta.url), 'utf8')
  const start = compose.indexOf('\n  app:\n')
  assert.notEqual(start, -1)
  const app = compose.slice(start).split(/\n  [\w-]+:\n/, 2)[1]
  assert.match(app, /- RELIQUARY_SHOWCASE_LIBRARY=\$\{RELIQUARY_SHOWCASE_LIBRARY:-\}/)
})
