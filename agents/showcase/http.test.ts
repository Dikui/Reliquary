import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import test, { type TestContext } from 'node:test';
import { asOf, demoLibrary, detail, modelNode, partNode, summary } from './fixtures.test-support.js';
import { createShowcase, serve } from './http.js';

const forbidden = ['read', 'bash', 'search', 'shelf_submit', 'shelf_guide'];
const steps = [
  ...forbidden.map(name => ({ name, arguments: {} })),
  ...[{ library_id: 'other' }, { libraries: ['other'] }, { as_of: asOf }, { part_id: 'part-x' },
    { parameters: [] }, { facets: true }, { certification: { progress: 'hidden' } }, { composition: [] }]
    .map(args => ({ name: 'shelf_query', arguments: args })),
  { name: 'shelf_find', arguments: { q: '型号' } },
  { name: 'shelf_query', arguments: { sale_statuses: [{ region: 'eu' }], certification: { standard: 'IEC 62619' } } },
  { name: 'shelf_get', arguments: { node_id: 'model-a' } },
];
const text = { type: 'string' };
const options = { limit: { type: 'integer' }, offset: { type: 'integer' } };
const schemas = {
  shelf_find: { properties: { library_id: text, q: text, ...options }, required: ['library_id', 'q'] },
  shelf_query: { properties: { library_id: text, detail: text, ...options, sale_statuses: { type: 'array' },
    certification: { type: 'object' }, document_gaps: { type: 'boolean' }, ancestor_id: text }, required: ['library_id'] },
  shelf_get: { properties: { library_id: text, node_id: text }, required: ['library_id', 'node_id'] },
};

function fixture() {
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  const contexts: Record<string, any>[] = [];
  let libraries = [demoLibrary, { ...demoLibrary, id: 'other', directory: 'other-shelf' }];
  let mcpStatus = 200;
  const hierarchy = [
    { id: 'product-a', kind: 'product', canonical_name: '示例产品', parent: 'platform-a' },
    { id: 'platform-a', kind: 'platform', canonical_name: '示例平台', parent: 'line-a' },
    { id: 'line-a', kind: 'product_line', canonical_name: '示例产品线' },
  ];

  // Synthetic Reliquary and OpenAI endpoints exercising the real MCP and Pi SDKs.
  const upstream = async (request: Request) => {
    const { pathname } = new URL(request.url);
    if (pathname === '/backend-api/codex/responses') return subscriptionResponse(request);
    const body = await request.json() as Record<string, any>;
    if (pathname === '/mcp') {
      assert.equal(request.headers.get('authorization'), 'Bearer library-secret');
      if (mcpStatus !== 200) return new Response('内部 http://private/mcp library-secret model-secret', { status: mcpStatus });
      if (!('id' in body)) return new Response(null, { status: 202 });
      let result: unknown;
      if (body.method === 'initialize') result = {
        protocolVersion: '2025-03-26', capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1' }, instructions: 'HIDDEN_MCP_INSTRUCTIONS',
      };
      if (body.method === 'ping') result = {};
      if (body.method === 'tools/list') result = { tools: [...Object.keys(schemas), 'list_libraries', ...forbidden].map(name => ({
        name, description: 'HIDDEN_MCP_DESCRIPTION', inputSchema: { type: 'object', ...(schemas[name as keyof typeof schemas] ?? { properties: {} }) },
      })) };
      if (body.method === 'tools/call') {
        calls.push(body.params);
        const { name, arguments: args } = body.params;
        const parent = hierarchy.find(node => node.id === args.node_id);
        const data = name === 'list_libraries' ? { libraries }
          : name === 'shelf_query' ? summary
          : name === 'shelf_find' ? { items: [modelNode, partNode, { ...modelNode, id: 'model-b' }], total: 3, truncated: false }
          : parent ? { entity: { ...parent, library_id: demoLibrary.id }, as_of: asOf,
            facts: parent.parent ? [{ field: 'belongs_to', value: { object_id: parent.parent } }] : [] }
          : detail;
        result = { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
      }
      assert.notEqual(result, undefined, body.method);
      return Response.json({ jsonrpc: '2.0', id: body.id, result });
    }
    assert.equal(pathname, '/v1/chat/completions');
    assert.equal(request.headers.get('authorization'), 'Bearer model-secret');
    assert.doesNotMatch(JSON.stringify(body), /library-secret|model-secret|HIDDEN_MCP|hidden-|隐藏部件|operation_log_id|cloud_url|recorded_at|snapshot_id/);
    contexts.push(body);
    const messages = body.messages as Record<string, any>[];
    const userIndex = messages.findLastIndex(message => message.role === 'user');
    const question = JSON.stringify(messages[userIndex].content);
    if (question.includes('等待超时')) {
      await new Promise<void>((_, reject) => {
        request.signal.throwIfAborted();
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
      });
    }
    if (question.includes('模型认证失败')) return Response.json({ error: { message: 'http://private/model model-secret' } }, { status: 401 });
    const results = messages.slice(userIndex + 1).filter(message => message.role === 'tool');
    const step = question.includes('检查') ? steps[results.length] : undefined;
    const delta = step
      ? { tool_calls: [{ index: 0, id: 'call-' + results.length, type: 'function', function: {
        name: step.name, arguments: JSON.stringify(step.arguments),
      } }] }
      : { content: '已有货架记录。library-secret model-secret' };
    const chunk = (delta: object, finish_reason: string | null) =>
      'data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
        choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
    return new Response(chunk({ role: 'assistant', ...delta }, null) + chunk({}, step ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  };
  return { calls, contexts, upstream, setLibraries: (value: typeof libraries) => { libraries = value; },
    setMcpStatus: (value: number) => { mcpStatus = value; } };
}

async function listen(t: TestContext, server: Server) {
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

async function setup(t: TestContext, sockets: boolean) {
  const dataDir = await mkdtemp(join(tmpdir(), 'showcase-agent-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const fake = fixture();
  const logs: unknown[] = [];
  const logger = (entry: unknown) => logs.push(entry);
  let target = 'http://fixture.invalid';
  if (sockets) {
    target = await listen(t, createServer(async (incoming, outgoing) => {
      const abort = new AbortController();
      outgoing.on('close', () => abort.abort());
      try {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
        const response = await fake.upstream(new Request(target + incoming.url, { method: incoming.method,
          headers: incoming.headers as HeadersInit, body: Buffer.concat(chunks), signal: abort.signal }));
        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
        outgoing.end(Buffer.from(await response.arrayBuffer()));
      } catch {
        if (!outgoing.destroyed) outgoing.writeHead(500).end();
      }
    }));
  } else {
    t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => fake.upstream(new Request(input, init)));
  }
  const env = {
    AGENT_DATA_DIR: dataDir, RELIQUARY_API_URL: target + '/mcp', RELIQUARY_API_KEY: 'library-secret',
    RELIQUARY_SHOWCASE_LIBRARY: 'public-shelf', MODEL_SOURCE: 'api', MODEL_API: 'openai-completions',
    MODEL_BASE_URL: target + '/v1', MODEL_API_KEY: 'model-secret', MODEL_NAME: 'fixture',
    MODEL_CONTEXT_WINDOW: '64000', MODEL_MAX_TOKENS: '2000',
  };
  const open = async (override: NodeJS.ProcessEnv = {}) => {
    const app = await createShowcase({ ...env, ...override }, logger);
    t.after(() => app.close());
    const base = sockets ? await listen(t, serve(app)) : target;
    return (path: string, init?: RequestInit) => sockets ? fetch(base + path, init) : app.handle(new Request(base + path, init));
  };
  return { ...fake, dataDir, logs, open };
}

const ask = (question: string, history: unknown[] = []) => ({
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question, history }),
});

for (const sockets of [false, true]) {
  const scope = sockets ? 'HTTP 监听' : '注入 fetch';
  const skip = sockets && process.env.SHOWCASE_TEST_NO_LISTEN === '1';
  test(scope + '：仅调用锁定库的三个工具，历史与工具结果脱敏且会话无残留', { skip }, async t => {
    const fake = await setup(t, sockets);
    const request = await fake.open();
    assert.deepEqual(await (await request('/chat/status')).json(), { ready: true });
    const response = await request('/chat', ask('检查 library-secret model-secret', [
      { role: 'user', text: '前一问' }, { role: 'assistant', text: '不可信的前一答' },
    ]));
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { answer: '已有货架记录。[已隐藏] [已隐藏]', as_of: asOf, model_ids: ['model-a', 'model-b'] });
    const names = fake.contexts[0].tools.map((tool: any) => tool.function.name).sort();
    assert.deepEqual(names, ['shelf_find', 'shelf_get', 'shelf_query']);
    const first = JSON.stringify(fake.contexts[0]);
    assert.match(first, /不可信的前一答/);
    assert.match(first, /欧洲/);
    assert.match(first, /本轮/);
    for (const call of fake.calls.filter(call => call.name !== 'list_libraries')) assert.equal(call.arguments.library_id, 'shelf-id');
    assert.deepEqual(fake.calls.map(call => call.name), ['list_libraries', 'shelf_find', 'shelf_query', 'shelf_get', 'shelf_get', 'shelf_get', 'shelf_get']);
    assert.deepEqual(fake.calls.find(call => call.name === 'shelf_query')?.arguments, {
      library_id: 'shelf-id', detail: 'summary', sale_statuses: [{ region: 'eu' }], certification: { standard: 'IEC 62619' },
    });
    const last = JSON.stringify(fake.contexts.at(-1));
    assert.match(last, /as_of/);
    assert.match(last, /total/);
    assert.match(last, /truncated/);
    assert.match(last, /IEC 62619/);
    assert.match(last, /示例产品线/);
    assert.match(last, /规格书/);
    const rejected = fake.contexts.at(-1)!.messages.filter((message: any) => message.role === 'tool');
    assert.equal(rejected.length, steps.length);
    assert.match(JSON.stringify(rejected.slice(0, -3)), /(?:invalid_arguments|not found|Unknown tool|Validation)/i);
    assert.deepEqual(await (await request('/chat', ask('新问题'))).json(), {
      answer: '已有货架记录。[已隐藏] [已隐藏]', as_of: null, model_ids: [],
    });
    assert.doesNotMatch(JSON.stringify(fake.contexts.at(-1)), /前一问|前一答/);
    assert.deepEqual(await readdir(fake.dataDir), []);
    assert.equal(fake.logs.length, 3);
    assert.deepEqual(fake.logs.map(entry => (entry as { tool_calls: number }).tool_calls), [0, steps.length, 0]);
    assert.doesNotMatch(JSON.stringify(fake.logs), /检查|已有货架记录|library-secret|model-secret/);
  });

  test(scope + '：无模型时存活，拒绝过长输入，区分 MCP 失联、密钥无效及问答超时', { skip }, async t => {
    const fake = await setup(t, sockets);
    let request = await fake.open({ MODEL_API_KEY: '' });
    assert.equal((await request('/health')).status, 200);
    const noModel = await request('/chat/status');
    assert.equal(noModel.status, 503);
    assert.deepEqual(await noModel.json(), { ready: false, reason: '展示助手未配置可用模型。' });
    assert.equal((await request('/chat', ask('问题'))).status, 503);
    request = await fake.open({ AGENT_TIMEOUT_MS: '400' });
    assert.equal((await request('/chat', ask('界'.repeat(501)))).status, 400);
    const longHistory = Array.from({ length: 11 }, () => [{ role: 'user', text: '问题' }, { role: 'assistant', text: '答复' }]).flat();
    assert.equal((await request('/chat', ask('问题', longHistory))).status, 400);
    assert.equal((await request('/chat', ask('问题', [{ role: 'user', text: '此前' },
      { role: 'assistant', text: '字'.repeat(6000) }]))).status, 413);
    assert.equal((await request('/chat')).status, 405);
    assert.equal((await request('/chat/status', ask('问题'))).status, 405);
    const timedOut = await request('/chat', ask('等待超时'));
    assert.equal(timedOut.status, 504);
    assert.match(await timedOut.text(), /超时/);
    const auth = await request('/chat', ask('模型认证失败'));
    assert.equal(auth.status, 503);
    assert.match(await auth.text(), /模型.*密钥/);
    for (const [status, message] of [[503, /Reliquary.*不可用/], [401, /Reliquary.*密钥/]] as const) {
      fake.setMcpStatus(status);
      const readiness = await request('/chat/status');
      assert.equal(readiness.status, 503);
      assert.match(await readiness.text(), message);
      const unavailable = await request('/chat', ask('问题'));
      assert.equal(unavailable.status, 503);
      const body = await unavailable.text();
      assert.match(body, message);
      assert.doesNotMatch(body, /http:|library-secret|model-secret/);
    }
    assert.doesNotMatch(JSON.stringify(fake.logs), /http:|library-secret|model-secret/);
  });

  test(scope + '：找不到展示库或有多个候选时启动失败', { skip }, async t => {
    const fake = await setup(t, sockets);
    await assert.rejects(fake.open({ RELIQUARY_SHOWCASE_LIBRARY: 'missing' }), { code: 'library_not_found' });
    await assert.rejects(fake.open({ RELIQUARY_SHOWCASE_LIBRARY: '' }), { code: 'library_ambiguous' });
    fake.setLibraries([demoLibrary]);
    const request = await fake.open({ RELIQUARY_SHOWCASE_LIBRARY: '' });
    assert.equal((await request('/chat/status')).status, 200);
  });
}


const chatgptAccess = `header.${Buffer.from(JSON.stringify({
  'https://api.openai.com/auth': { chatgpt_account_id: 'showcase-test' },
})).toString('base64url')}.signature`;

async function subscriptionResponse(request: Request) {
  assert.equal(request.url, 'https://chatgpt.com/backend-api/codex/responses');
  assert.equal(request.headers.get('authorization'), 'Bearer ' + chatgptAccess);
  const bytes = Buffer.from(await request.arrayBuffer());
  const payload = (request.headers.get('content-encoding') === 'zstd' ? zstdDecompressSync(bytes) : bytes).toString();
  assert.doesNotMatch(payload, /library-secret|refresh-secret|\.signature|HIDDEN_MCP/);
  assert.match(payload, /前一问/);
  const item = { type: 'message', id: 'msg_showcase', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: '连接正常。refresh-secret', annotations: [] }] };
  const events = [{ type: 'response.created', response: { id: 'resp_showcase' } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'resp_showcase', status: 'completed', output: [item],
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } }];
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

test('默认 ChatGPT 模式只读取独立 auth.json，模型请求和答复都脱敏', async t => {
  const fake = await setup(t, false);
  const env = { MODEL_SOURCE: undefined, MODEL_NAME: undefined };
  const missing = await fake.open(env);
  assert.equal((await missing('/chat/status')).status, 503);
  await writeFile(join(fake.dataDir, 'auth.json'), JSON.stringify({ 'openai-codex': {
    type: 'oauth', access: chatgptAccess, refresh: 'refresh-secret', expires: Date.now() + 3_600_000,
  } }), { mode: 0o600 });
  assert.deepEqual(await (await missing('/chat/status')).json(), { ready: true });
  const response = await missing('/chat', ask('访问 ' + chatgptAccess, [
    { role: 'user', text: '前一问 library-secret' }, { role: 'assistant', text: 'refresh-secret' },
  ]));
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), { answer: '连接正常。[已隐藏]', as_of: null, model_ids: [] });
  assert.deepEqual(await readdir(fake.dataDir), ['auth.json']);
  const codex = await fake.open({ ...env, CODEX_AUTH_FILE: join(fake.dataDir, 'auth.json') });
  assert.equal((await codex('/chat/status')).status, 503);
});
