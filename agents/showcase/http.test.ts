import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import test, { type TestContext } from 'node:test';
import { asOf, demoLibrary, detail, modelNode, partNode, summary } from './fixtures.test-support.js';
import { createShowcase, serve, verifyShowcase } from './http.js';
import { loginShowcase } from './login.js';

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
const scopeSteps = [
  ...['product-a', 'platform-a', 'part-x', 'not-recorded', 'missing'].map(node_id => ({ name: 'shelf_get', arguments: { node_id } })),
  ...['product-a', 'platform-a', 'model-a', 'line-a'].map(ancestor_id => ({ name: 'shelf_query', arguments: { ancestor_id } })),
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
  let verificationTool = false;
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
        if (args.node_id === 'missing') {
          result = { isError: true, content: [{ type: 'text', text: 'shelf node not found' }] };
          return Response.json({ jsonrpc: '2.0', id: body.id, result });
        }
        const parser = libraries.find(library => library.id === args.library_id)?.shelf_config.parsers[0];
        const foundModel = parser ? { ...modelNode, canonical_name: modelNode.canonical_name + ' ' + parser.authorization.split(' ')[1] } : modelNode;
        const data = name === 'list_libraries' ? { libraries }
          : name === 'shelf_query' ? summary
          : name === 'shelf_find' ? { items: [foundModel, partNode, { ...modelNode, id: 'model-b' }].map(
            node => ({ ...node, library_id: args.library_id })), total: 3, truncated: false }
          : parent ? { entity: { ...parent, library_id: demoLibrary.id }, as_of: asOf, recorded: true,
            facts: parent.parent ? [{ field: 'belongs_to', value: { object_id: parent.parent } }] : [] }
          : args.node_id === 'not-recorded' ? { ...detail, recorded: false, entity: { ...modelNode, id: 'not-recorded', canonical_name: '隐藏的未记录型号' } }
          : args.node_id === partNode.id ? { entity: partNode, recorded: true, as_of: asOf }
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
    const parserCheck = question.includes('解析器');
    const step = question.includes('验收') && verificationTool && !results.length ? { name: 'shelf_query', arguments: { limit: 1 } }
      : question.includes('检查') ? steps[results.length]
      : question.includes('节点范围') ? scopeSteps[results.length]
      : (question.includes('换库') || parserCheck) && !results.length ? { name: 'shelf_find', arguments: { q: '型号' } }
      : undefined;
    if (parserCheck) assert.doesNotMatch(JSON.stringify(body), /synthetic-parser-key|synthetic-second-parser-key/);
    const delta = step
      ? { tool_calls: [{ index: 0, id: 'call-' + results.length, type: 'function', function: {
        name: step.name, arguments: JSON.stringify(step.arguments),
      } }] }
      : { content: parserCheck
        ? 'synthetic-parser-key synthetic-second-parser-key'
        : '已有货架记录。library-secret model-secret' };
    const chunk = (delta: object, finish_reason: string | null) =>
      'data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
        choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
    return new Response(chunk({ role: 'assistant', ...delta }, null) + chunk({}, step ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  };
  return { calls, contexts, upstream, enableVerificationTool: () => { verificationTool = true; },
    setLibraries: (value: typeof libraries) => { libraries = value; },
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

async function setup(t: TestContext, sockets: boolean, probeStatus?: () => Promise<Response>) {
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
    t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (probeStatus && request.url === 'http://127.0.0.1:8790/chat/status') return probeStatus();
      return fake.upstream(request);
    });
  }
  const env = {
    AGENT_DATA_DIR: dataDir, RELIQUARY_API_URL: target + '/mcp', RELIQUARY_API_KEY: 'library-secret',
    RELIQUARY_SHOWCASE_LIBRARY: 'public-shelf', MODEL_SOURCE: 'api', MODEL_API: 'openai-completions',
    MODEL_BASE_URL: target + '/v1', MODEL_API_KEY: 'model-secret', MODEL_NAME: 'fixture',
    MODEL_CONTEXT_WINDOW: '64000', MODEL_MAX_TOKENS: '2000',
  };
  const open = async (override: NodeJS.ProcessEnv = {}) => {
    const app = await createShowcase({ ...env, ...override }, logger);
    const base = sockets ? await listen(t, serve(app)) : target;
    return (path: string, init?: RequestInit) => sockets ? fetch(base + path, init) : app.handle(new Request(base + path, init));
  };
  return { ...fake, dataDir, env, logs, open };
}

const ask = (question: string, history: unknown[] = []) => ({
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question, history }),
});

test('配置验收要求真实货架工具成功，成功后才开放相同配置的访客入口', async t => {
  let runningStatus: () => Promise<Response> = async () => { throw new Error('showcase not listening'); };
  const fake = await setup(t, false, () => runningStatus());
  const candidate = { SHOWCASE_AGENT_SETUP_ID: 'candidate' };
  const request = await fake.open(candidate);
  assert.equal((await request('/health')).status, 200);
  assert.equal((await request('/chat/status')).status, 503);
  assert.equal((await request('/chat', ask('访客问题'))).status, 503);
  assert.equal(fake.contexts.length, 0);

  await assert.rejects(verifyShowcase({ ...fake.env, ...candidate }), /未成功调用货架工具/);
  assert.equal((await request('/chat/status')).status, 503);
  fake.enableVerificationTool();
  await assert.rejects(verifyShowcase({ ...fake.env, ...candidate }), /无法确认运行中的展示助手状态/);
  assert.equal((await request('/chat/status')).status, 503);
  runningStatus = () => request('/chat/status');
  assert.match(await verifyShowcase({ ...fake.env, ...candidate }), /已有货架记录/);
  assert.ok(fake.calls.some(call => call.name === 'shelf_query' && call.arguments.library_id === 'shelf-id'));
  assert.deepEqual(await (await request('/chat/status')).json(), { ready: true });

  const reconfigured = await fake.open({ SHOWCASE_AGENT_SETUP_ID: 'new-candidate' });
  assert.equal((await reconfigured('/chat/status')).status, 503);
});

test('配置验收结束后后续请求使用原生 fetch', async () => {
  const response = await fetch('data:text/plain,showcase');
  assert.equal(await response.text(), 'showcase');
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
    assert.deepEqual(fake.calls.filter(call => call.name !== 'list_libraries').map(call => call.name), [
      'shelf_find', 'shelf_query', 'shelf_get', 'shelf_get', 'shelf_get', 'shelf_get',
    ]);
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

  test(scope + '：每轮重选展示库，找不到或出现歧义时不查询货架', { skip }, async t => {
    const fake = await setup(t, sockets);
    fake.setLibraries([demoLibrary]);
    const request = await fake.open({ RELIQUARY_SHOWCASE_LIBRARY: '' });
    assert.equal((await request('/health')).status, 200);
    let start = fake.calls.length;
    assert.equal((await request('/chat', ask('换库'))).status, 200);
    assert.deepEqual(fake.calls.slice(start).map(call => [call.name, call.arguments.library_id]), [
      ['list_libraries', undefined], ['shelf_find', demoLibrary.id],
    ]);
    const second = { ...demoLibrary, id: 'new-shelf-id', name: '第二展示库', directory: 'new-shelf' };
    fake.setLibraries([second]);
    start = fake.calls.length;
    assert.equal((await request('/chat', ask('换库'))).status, 200);
    assert.deepEqual(fake.calls.slice(start).map(call => [call.name, call.arguments.library_id]), [
      ['list_libraries', undefined], ['shelf_find', second.id],
    ]);
    for (const [libraries, message] of [[[], /未找到.*展示库/], [[second, demoLibrary], /多个.*展示库/]] as const) {
      fake.setLibraries([...libraries]);
      start = fake.calls.length;
      const modelRequests = fake.contexts.length;
      const chat = await request('/chat', ask('换库'));
      assert.equal(chat.status, 503);
      assert.match(await chat.text(), message);
      assert.deepEqual(fake.calls.slice(start).map(call => call.name), ['list_libraries']);
      assert.equal(fake.contexts.length, modelRequests);
      const status = await request('/chat/status');
      assert.equal(status.status, 503);
      assert.match((await status.json()).reason, message);
    }
    const missing = await fake.open({ RELIQUARY_SHOWCASE_LIBRARY: 'missing' });
    assert.equal((await missing('/chat', ask('换库'))).status, 503);
  });

  test(scope + '：公开详情只展示有记录的型号与产品线，只有产品线可用于筛选', { skip }, async t => {
    const fake = await setup(t, sockets);
    const request = await fake.open();
    const response = await request('/chat', ask('节点范围'));
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual((await response.json()).model_ids, ['model-a']);
    const results = fake.contexts.at(-1)!.messages.filter((message: any) => message.role === 'tool')
      .map((message: any) => JSON.parse(message.content));
    const [product, platform, part, unrecorded, missing, ...rest] = results;
    for (const result of [product, platform, part, unrecorded]) assert.deepEqual(result, missing);
    assert.equal(missing.ok, false);
    assert.doesNotMatch(JSON.stringify(results), /product-a|platform-a|not-recorded|隐藏的未记录型号/);
    const [productFilter, platformFilter, modelFilter, lineFilter, model] = rest;
    for (const result of [productFilter, platformFilter, modelFilter]) assert.equal(result.ok, false);
    assert.equal(lineFilter.ok, true);
    assert.deepEqual(fake.calls.filter(call => call.name === 'shelf_query').map(call => call.arguments.ancestor_id), ['line-a']);
    assert.equal(model.data.models[0].product_name, '示例产品');
    assert.equal(model.data.models[0].platform, '示例平台');
    assert.deepEqual(model.data.models[0].product_line, { id: 'line-a', name: '示例产品线' });
  });

  test(scope + '：选库后屏蔽解析器凭据', { skip }, async t => {
    const fake = await setup(t, sockets);
    const request = await fake.open();
    fake.setLibraries([{ ...demoLibrary, shelf_config: { ...demoLibrary.shelf_config, parsers: [
      { authorization: 'Bearer synthetic-parser-key' }, { authorization: 'Basic synthetic-second-parser-key' },
    ] } }]);
    const result = await request('/chat', ask('解析器 synthetic-parser-key', [
      { role: 'user', text: '历史' }, { role: 'assistant', text: 'Basic synthetic-second-parser-key' },
    ]));
    assert.equal(result.status, 200, await result.clone().text());
    assert.equal((await result.json()).answer, '[已隐藏] [已隐藏]');
    const toolResult = fake.contexts.at(-1)!.messages.find((message: any) => message.role === 'tool');
    assert.equal(JSON.parse(toolResult.content).data.items[0].name, '型号 A [已隐藏]');
    assert.doesNotMatch(JSON.stringify(fake.logs), /synthetic-(?:second-)?parser-key/);
  });

  test(scope + '：跨站 POST 在访问 MCP 和模型前拒绝', { skip }, async t => {
    const fake = await setup(t, sockets);
    const request = await fake.open();
    const before = fake.calls.length;
    const body = ask('跨站测试');
    const blocked = await request('/chat', { ...body, headers: { ...body.headers, 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(blocked.status, 403);
    assert.equal(fake.calls.length, before);
    assert.equal(fake.contexts.length, 0);
    const allowed = await request('/chat', { ...body, headers: { ...body.headers, 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(allowed.status, 200, await allowed.clone().text());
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

test('ChatGPT 浏览器登录只写助手的数据目录，重复授权也保持文件权限', async t => {
  if (process.env.SHOWCASE_TEST_NO_LISTEN === '1') {
    t.mock.method(Server.prototype, 'listen', () => { throw new Error('sandbox'); });
  }
  const root = await mkdtemp(join(tmpdir(), 'showcase-login-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const internal = join(root, 'pi');
  const showcase = join(root, 'showcase');
  await mkdir(internal);
  const internalAuth = join(internal, 'auth.json');
  const original = '{"openai-codex":{"type":"oauth","refresh":"internal-credential"}}';
  await writeFile(internalAuth, original, { mode: 0o600 });
  let refresh = 'showcase-first';
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), 'https://auth.openai.com/oauth/token');
    assert.equal(new URLSearchParams(String(init?.body)).get('redirect_uri'), 'http://localhost:1455/auth/callback');
    return Response.json({ access_token: chatgptAccess, refresh_token: refresh, expires_in: 3_600 });
  });
  const interaction: Parameters<typeof loginShowcase>[0] = {
    notify: () => {},
    prompt: async prompt => {
      assert.equal(prompt.type, 'manual_code');
      return 'synthetic-authorization-code';
    },
  };
  const env = { AGENT_DATA_DIR: showcase, PI_CODING_AGENT_DIR: internal, CODEX_AUTH_FILE: internalAuth };
  await loginShowcase(interaction, env);
  const auth = join(showcase, 'auth.json');
  assert.equal(JSON.parse(await readFile(auth, 'utf8'))['openai-codex'].refresh, refresh);
  await chmod(auth, 0o644);
  refresh = 'showcase-renewed';
  await loginShowcase(interaction, env);
  assert.equal(JSON.parse(await readFile(auth, 'utf8'))['openai-codex'].refresh, refresh);
  assert.equal((await stat(auth)).mode & 0o777, 0o600);
  assert.equal(await readFile(internalAuth, 'utf8'), original);
});
