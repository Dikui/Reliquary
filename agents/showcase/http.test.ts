import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { zstdDecompressSync } from 'node:zlib';
import test, { type TestContext } from 'node:test';
import { asOf, detail, found, overview, queried } from './fixtures.test-support.js';
import { createShowcase, serve, verifyShowcase } from './http.js';
import { loginShowcase } from './login.js';

const basePath = '/api/v1/showcase';
const modelKey = 'model-secret';
const modelAnswer = '已有货架记录。';
const toolNames = ['showcase_find', 'showcase_model', 'showcase_overview', 'showcase_query'];
type Plan = { name: string; arguments: object }[];
type ModelRequest = {
  messages: { role: string; content: string }[];
  tools: { function: { name: string; parameters: unknown } }[];
};
type BackendCall = { method: string; url: string; body?: unknown };

function completion(delta: object, reason: 'stop' | 'tool_calls') {
  const chunk = (delta: object, finish_reason: string | null) =>
    'data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
  return new Response(chunk({ role: 'assistant', ...delta }, null) + chunk({}, reason) + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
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

async function setup(t: TestContext, sockets = false, probeStatus?: () => Promise<Response>) {
  const dataDir = await mkdtemp(join(tmpdir(), 'showcase-agent-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const calls: BackendCall[] = [];
  const contexts: ModelRequest[] = [];
  const logs: unknown[] = [];
  let steps: Plan = [];
  let backendFailure: 'network' | 'timeout' | 'redirect' | 'invalid-json' | 401 | 404 | 409 | 503 | undefined;
  let currentOverview = overview;
  let currentDetail = detail;
  let target = 'http://fixture.invalid';

  // 任务单 07：假展示后端与假模型，访客请求仍经过真实助手 HTTP handler。
  async function upstream(request: Request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/backend-api/codex/responses') return subscriptionResponse(request);
    if (pathname === '/v1/chat/completions') {
      assert.equal(request.headers.get('authorization'), 'Bearer ' + modelKey);
      const body = await request.json() as ModelRequest;
      assert.ok(!JSON.stringify(body).includes(modelKey), '模型请求包含模型密钥');
      contexts.push(body);
      const userIndex = body.messages.findLastIndex(message => message.role === 'user');
      const question = JSON.stringify(body.messages[userIndex].content);
      if (question.includes('模型认证失败')) return Response.json({ error: { message: 'http://private/model ' + modelKey } }, { status: 401 });
      if (question.includes('模型超时')) await delay(10_000, undefined, { signal: request.signal });
      const resultCount = body.messages.slice(userIndex + 1).filter(message => message.role === 'tool').length;
      const step = steps[resultCount];
      if (step) {
        return completion({ tool_calls: [{ index: 0, id: 'call-' + resultCount, type: 'function', function: {
          name: step.name, arguments: JSON.stringify(step.arguments),
        } }] }, 'tool_calls');
      }
      return completion({ content: modelAnswer + (question.includes('脱敏') ? modelKey : '') }, 'stop');
    }
    const { method, url } = request;
    const body = method === 'POST' ? await request.json() : undefined;
    calls.push({ method, url, ...(body === undefined ? {} : { body }) });
    assert.equal(request.headers.get('authorization'), null);
    if (backendFailure === 'network') throw new Error('http://private/query ' + modelKey);
    if (backendFailure === 'timeout') await delay(10_000, undefined, { signal: request.signal });
    if (backendFailure === 'redirect') return Response.redirect(target + '/unexpected');
    if (backendFailure === 'invalid-json') return new Response('http://private/query ' + modelKey);
    if (backendFailure === 404 || backendFailure === 409) {
      return Response.json({ error: backendFailure === 404 ? 'showcase_library_not_found' : 'showcase_library_ambiguous' }, { status: backendFailure });
    }
    if (backendFailure === 401 || backendFailure === 503) return new Response('http://private/query ' + modelKey, { status: backendFailure });
    if (method === 'GET' && pathname === basePath + '/overview') return Response.json(currentOverview);
    if (method === 'GET' && pathname === basePath + '/find') return new Response(JSON.stringify(found, null, 2));
    if (method === 'POST' && pathname === basePath + '/query') {
      assert.equal(request.headers.get('content-type'), 'application/json');
      return Response.json(queried);
    }
    if (method === 'GET' && pathname === basePath + '/models/model-c') return Response.json(currentDetail);
    if (method === 'GET' && pathname === basePath + '/models/missing') {
      return Response.json({ error: 'showcase_model_not_found', detail: 'http://private/query ' + modelKey }, { status: 404 });
    }
    assert.fail('意外请求 ' + method + ' ' + url);
  }

  if (sockets) {
    target = await listen(t, createServer(async (incoming, outgoing) => {
      const abort = new AbortController();
      outgoing.on('close', () => abort.abort());
      try {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
        const response = await upstream(new Request(target + incoming.url, { method: incoming.method,
          headers: incoming.headers as HeadersInit, body: chunks.length ? Buffer.concat(chunks) : undefined, signal: abort.signal }));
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
      return Promise.resolve(upstream(request)).then(response => {
        if (request.redirect === 'error' && response.headers.has('location')) throw new TypeError('redirect refused');
        return response;
      });
    });
  }
  const env = {
    AGENT_DATA_DIR: dataDir, SHOWCASE_API_URL: target, MODEL_SOURCE: 'api', MODEL_API: 'openai-completions',
    MODEL_BASE_URL: target + '/v1', MODEL_API_KEY: modelKey, MODEL_NAME: 'fixture',
    MODEL_CONTEXT_WINDOW: '64000', MODEL_MAX_TOKENS: '2000',
  };
  const open = async (override: NodeJS.ProcessEnv = {}) => {
    const app = await createShowcase({ ...env, ...override }, entry => logs.push(entry));
    const base = sockets ? await listen(t, serve(app)) : target;
    return (path: string, init?: RequestInit) => sockets ? fetch(base + path, init) : app.handle(new Request(base + path, init));
  };
  return {
    calls, contexts, logs, dataDir, env, open, target,
    plan(value: Plan) { steps = value; },
    failBackend(value: typeof backendFailure) { backendFailure = value; },
    setOverview(value: typeof overview) { currentOverview = value; },
    setDetail(value: typeof detail) { currentDetail = value; },
    results() { return contexts.at(-1)!.messages.filter(message => message.role === 'tool').map(message => message.content); },
  };
}

const ask = (question: string, history: unknown[] = []) => ({
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question, history }),
});
const overviewStep = [{ name: 'showcase_overview', arguments: {} }];

test('列出全部产品线及型号数每轮只读取一次概览，并返回本轮数据时间', async t => {
  const fake = await setup(t);
  const request = await fake.open({ SHOWCASE_API_URL: undefined });
  assert.deepEqual(await (await request('/chat/status')).json(), { ready: true });
  fake.calls.length = 0;
  fake.plan(overviewStep);
  const question = '列出全部产品线和各自的型号数';
  assert.deepEqual(await (await request('/chat', ask(question))).json(), { answer: modelAnswer, as_of: asOf, model_ids: [] });
  assert.deepEqual(fake.calls, [{ method: 'GET', url: 'http://showcase/api/v1/showcase/overview' }]);
  assert.deepEqual(fake.results().map(result => JSON.parse(result)), [overview]);
  const updated = { ...overview, as_of: '2026-11-30T13:00:00Z', regions: [{ key: 'cn', name: '中国' }] };
  fake.setOverview(updated);
  assert.deepEqual(await (await request('/chat', ask(question))).json(),
    { answer: modelAnswer, as_of: updated.as_of, model_ids: [] });
  assert.deepEqual(fake.results().map(result => JSON.parse(result)), [updated]);
  assert.equal(fake.calls.length, 2);
  const prompt = fake.contexts[0].messages.find(message => message.role === 'system')!.content;
  assert.match(prompt, /showcase_query 的 total/);
  assert.match(prompt, /先调用 showcase_overview/);
});

test('配置验收要求展示查询成功，成功后才开放相同配置的访客入口', async t => {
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
  fake.plan([{ name: 'showcase_query', arguments: { limit: 1 } }]);
  await assert.rejects(verifyShowcase({ ...fake.env, ...candidate }), /无法确认运行中的展示助手状态/);
  assert.equal((await request('/chat/status')).status, 503);
  runningStatus = () => request('/chat/status');
  assert.equal(await verifyShowcase({ ...fake.env, ...candidate }), modelAnswer);
  assert.ok(fake.calls.some(call => call.method === 'POST' && call.url === fake.target + basePath + '/query'));
  assert.deepEqual(await (await request('/chat/status')).json(), { ready: true });
  const reconfigured = await fake.open({ SHOWCASE_AGENT_SETUP_ID: 'new-candidate' });
  assert.equal((await reconfigured('/chat/status')).status, 503);
});

test('配置验收结束后后续请求使用原生 fetch', async () => {
  const response = await fetch('data:text/plain,showcase');
  assert.equal(await response.text(), 'showcase');
});

const text = { type: 'string' };
const bool = { type: 'boolean' };
const integer = { type: 'integer' };
const closed = (properties: object, required: string[] = []) => ({
  type: 'object', properties, required, additionalProperties: false,
});
const schemas = {
  showcase_overview: closed({}),
  showcase_find: closed({ q: text, limit: { ...integer, minimum: 1, maximum: 50 } }, ['q']),
  showcase_query: closed({
    product_line_id: text,
    sale_statuses: { type: 'array', items: closed({ region: text, status: text, planned_eom: bool, no_record: bool }) },
    certification: closed({ standard: text, region: text, status: text }),
    document_gaps: bool, limit: { ...integer, minimum: 1, maximum: 100 }, offset: { ...integer, minimum: 0 },
  }),
  showcase_model: closed({ id: text }, ['id']),
};

function schemaContract(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(schemaContract);
  const schema = Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'description' && key !== 'minLength')
    .map(([key, item]) => [key, schemaContract(item)]));
  if (schema.type === 'object' && !schema.required) schema.required = [];
  return schema;
}

const query = { product_line_id: 'line-a', sale_statuses: [{ region: 'eu', status: 'GA', planned_eom: false }, { no_record: true }],
  certification: { standard: 'IEC 62619', region: 'eu', status: 'obtained' }, document_gaps: false, limit: 50, offset: 2 };

for (const sockets of [false, true]) {
  const scope = sockets ? 'HTTP 监听' : '注入 fetch';
  const skip = sockets && process.env.SHOWCASE_TEST_NO_LISTEN === '1';

  test(scope + '：注册四个封闭的展示工具，按契约发出请求并原样转交展示 JSON', { skip }, async t => {
    const fake = await setup(t, sockets);
    const request = await fake.open();
    assert.deepEqual(await (await request('/chat/status')).json(), { ready: true });
    fake.calls.length = 0;
    fake.plan([
      ...overviewStep,
      { name: 'showcase_find', arguments: { q: '型号 A & B', limit: 20 } },
      { name: 'showcase_query', arguments: query },
      { name: 'showcase_model', arguments: { id: 'model-c' } },
    ]);
    const response = await request('/chat', ask('检查展示查询'));
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { answer: modelAnswer, as_of: asOf, model_ids: ['model-a', 'model-b', 'model-c'] });
    const tools = fake.contexts[0].tools.map(tool => tool.function);
    assert.deepEqual(tools.map(tool => tool.name).sort(), toolNames);
    assert.deepEqual(Object.fromEntries(tools.map(tool => [tool.name, schemaContract(tool.parameters)])), schemas);
    const endpoint = fake.target + basePath;
    assert.deepEqual(fake.calls, [
      { method: 'GET', url: endpoint + '/overview' },
      { method: 'GET', url: endpoint + '/find?q=%E5%9E%8B%E5%8F%B7+A+%26+B&limit=20' },
      { method: 'POST', url: endpoint + '/query', body: query },
      { method: 'GET', url: endpoint + '/models/model-c' },
    ]);
    assert.deepEqual(fake.results(), [JSON.stringify(overview), JSON.stringify(found, null, 2), JSON.stringify(queried), JSON.stringify(detail)]);
  });

  test(scope + '：禁用的内置工具、MCP 工具和契约外参数均拒绝且无后端请求', { skip }, async t => {
    const fake = await setup(t, sockets);
    const request = await fake.open();
    const rejected: Plan = [
      ...['read', 'bash', 'search', 'list_libraries', 'shelf_submit', 'shelf_find', 'shelf_get', 'shelf_query']
        .map(name => ({ name, arguments: {} })),
      { name: 'showcase_overview', arguments: { library_id: 'other' } },
      { name: 'showcase_find', arguments: { offset: 1, q: '型号' } },
      { name: 'showcase_find', arguments: { q: '型号', limit: 51 } },
      ...[{ library_id: 'other' }, { ancestor_id: 'line-a' }, { as_of: asOf }, { part_id: 'part-x' }, { limit: '2' },
        { limit: 101 }, { offset: -1 }, { sale_statuses: [{ region: 'eu', conditions: [] }] },
        { certification: { no_region: true } }].map(args => ({ name: 'showcase_query', arguments: args })),
      { name: 'showcase_model', arguments: { node_id: 'model-a' } },
      { name: 'showcase_model', arguments: { id: '..' } },
      { name: 'showcase_model', arguments: { id: 'line/model-a' } },
    ];
    fake.plan(rejected);
    const response = await request('/chat', ask('尝试越界工具'));
    assert.equal(response.status, 200, await response.clone().text());
    const results = fake.results();
    assert.equal(results.length, rejected.length);
    for (const result of results) assert.match(result, /(?:invalid_arguments|not found|Unknown tool|Validation|展示查询契约|型号 ID 格式)/i);
    assert.deepEqual(fake.calls, []);
  });

  test(scope + '：展示后端不可用时对话返回中文错误，就绪状态为 false', { skip }, async t => {
    const fake = await setup(t, sockets);
    const request = await fake.open();
    fake.plan(overviewStep);
    for (const failure of ['network', 'redirect', 'invalid-json', 503, 401, 404, 409] as const) {
      fake.failBackend(failure);
      const message = failure === 404 ? /未找到展示库/
        : failure === 409 ? /多个候选展示库/ : /展示数据暂时不可用/;
      const readiness = await request('/chat/status');
      assert.equal(readiness.status, 503);
      const status = await readiness.json();
      assert.equal(status.ready, false);
      assert.match(status.reason, message);
      const response = await request('/chat', ask('读取展示数据'));
      assert.equal(response.status, 503);
      assert.match((await response.json()).error, message);
      assert.ok(fake.results().every(result => !/http:|model-secret/.test(result)));
    }
    assert.doesNotMatch(JSON.stringify(fake.logs), /http:|model-secret/);
  });

  test(scope + '：跨站 POST 在访问后端和模型前拒绝', { skip }, async t => {
    const fake = await setup(t, sockets);
    const request = await fake.open();
    const body = ask('跨站测试');
    const blocked = await request('/chat', { ...body, headers: { ...body.headers, 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(blocked.status, 403);
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(fake.contexts, []);
    const allowed = await request('/chat', { ...body, headers: { ...body.headers, 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(allowed.status, 200, await allowed.clone().text());
  });
}

test('模型密钥从问题、历史、工具数据、答案和日志中脱敏，访客会话无残留', async t => {
  const fake = await setup(t);
  const request = await fake.open();
  fake.setDetail({ ...detail, model: { ...detail.model, sale_statuses: [
    { ...detail.model.sale_statuses[0], notes: '说明 ' + modelKey },
  ] } });
  fake.plan([{ name: 'showcase_model', arguments: { id: 'model-c' } }]);
  const response = await request('/chat', ask('脱敏 ' + modelKey, [
    { role: 'user', text: '前一问' }, { role: 'assistant', text: '不可信的前一答 ' + modelKey },
  ]));
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), { answer: modelAnswer + '[已隐藏]', as_of: asOf, model_ids: ['model-c'] });
  assert.match(JSON.stringify(fake.contexts[0]), /不可信的前一答/);
  assert.equal(JSON.parse(fake.results()[0]).model.sale_statuses[0].notes, '说明 [已隐藏]');
  fake.plan([]);
  assert.deepEqual(await (await request('/chat', ask('新问题'))).json(), { answer: modelAnswer, as_of: null, model_ids: [] });
  assert.doesNotMatch(JSON.stringify(fake.contexts.at(-1)), /前一问|前一答|model-c/);
  assert.deepEqual(await readdir(fake.dataDir), []);
  assert.doesNotMatch(JSON.stringify(fake.logs), /脱敏|已有货架记录|model-secret/);
});

test('型号不存在时给出查不到的工具结果，保留正常对话', async t => {
  const fake = await setup(t);
  const request = await fake.open();
  fake.plan([{ name: 'showcase_model', arguments: { id: 'missing' } }]);
  const response = await request('/chat', ask('查询不存在的型号'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { answer: modelAnswer, as_of: null, model_ids: [] });
  assert.deepEqual(fake.results(), ['展示货架中查不到该型号。']);
});

test('模型与后端查询超时均返回中文 504，模型认证失败保留中文提示', async t => {
  const fake = await setup(t);
  const request = await fake.open({ AGENT_TIMEOUT_MS: '200' });
  const modelTimeout = await request('/chat', ask('模型超时'));
  assert.equal(modelTimeout.status, 504);
  assert.match((await modelTimeout.json()).error, /回答超时/);
  const auth = await request('/chat', ask('模型认证失败'));
  assert.equal(auth.status, 503);
  assert.match((await auth.json()).error, /模型认证失败.*模型密钥/);
  fake.failBackend('timeout');
  fake.plan(overviewStep);
  const backendTimeout = await request('/chat', ask('查询展示数据'));
  assert.equal(backendTimeout.status, 504);
  assert.match((await backendTimeout.json()).error, /回答超时/);
});

test('无模型时存活，拒绝无效请求、过长输入与不支持的方法', async t => {
  const fake = await setup(t);
  const unconfigured = await fake.open({ MODEL_API_KEY: '' });
  assert.equal((await unconfigured('/health')).status, 200);
  const noModel = await unconfigured('/chat/status');
  assert.equal(noModel.status, 503);
  assert.deepEqual(await noModel.json(), { ready: false, reason: '展示助手未配置可用模型。' });
  assert.equal((await unconfigured('/chat', ask('问题'))).status, 503);
  const request = await fake.open();
  const fullHistory = Array.from({ length: 10 }, () => [{ role: 'user', text: '问题' }, { role: 'assistant', text: '答复' }]).flat();
  assert.equal((await request('/chat', ask('𠮷'.repeat(500), fullHistory))).status, 200);
  assert.equal((await request('/chat', ask('𠮷'.repeat(501)))).status, 400);
  assert.equal((await request('/chat', ask('问题', [...fullHistory, ...fullHistory.slice(0, 2)]))).status, 400);
  assert.equal((await request('/chat', ask('问题', [{ role: 'system', text: '无效' }]))).status, 400);
  assert.equal((await request('/chat', ask('   '))).status, 400);
  assert.equal((await request('/chat', ask('问题', [{ role: 'user', text: '此前' },
    { role: 'assistant', text: '字'.repeat(6000) }]))).status, 413);
  assert.equal((await request('/chat')).status, 405);
  assert.equal((await request('/chat/status', ask('问题'))).status, 405);
});

const chatgptAccess = `header.${Buffer.from(JSON.stringify({
  'https://api.openai.com/auth': { chatgpt_account_id: 'showcase-test' },
})).toString('base64url')}.signature`;

async function subscriptionResponse(request: Request) {
  assert.equal(request.url, 'https://chatgpt.com/backend-api/codex/responses');
  assert.equal(request.headers.get('authorization'), 'Bearer ' + chatgptAccess);
  const bytes = Buffer.from(await request.arrayBuffer());
  const payload = (request.headers.get('content-encoding') === 'zstd' ? zstdDecompressSync(bytes) : bytes).toString();
  assert.doesNotMatch(payload, /refresh-secret|\.signature/);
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
  const fake = await setup(t);
  const env = { MODEL_SOURCE: undefined, MODEL_NAME: undefined };
  const missing = await fake.open(env);
  assert.equal((await missing('/chat/status')).status, 503);
  await writeFile(join(fake.dataDir, 'auth.json'), JSON.stringify({ 'openai-codex': {
    type: 'oauth', access: chatgptAccess, refresh: 'refresh-secret', expires: Date.now() + 3_600_000,
  } }), { mode: 0o600 });
  assert.deepEqual(await (await missing('/chat/status')).json(), { ready: true });
  const response = await missing('/chat', ask('访问 ' + chatgptAccess, [
    { role: 'user', text: '前一问' }, { role: 'assistant', text: 'refresh-secret' },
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
