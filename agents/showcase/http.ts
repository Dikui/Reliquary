import { readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { readStoredCredential } from '@earendil-works/pi-coding-agent';
import { loadConfig, loadDataDir } from '../chat/config.js';
import { QueryError, record } from '../chat/output.js';
import { modelRuntime } from '../chat/pi.js';
import { mcpFailure, modelAuthError, openSession, openShelf, type Turn } from './agent.js';

const maxBody = 16 * 1024;
const invalidRequest = () => new QueryError('invalid_request', '请输入 1 至 500 字的问题，历史最多包含 10 轮问答。');
const noModel = () => new QueryError('model_unconfigured', '展示助手未配置可用模型。');
const down = () => new QueryError('model_unavailable', '模型暂时不可用，请稍后再试。');
const verificationFile = '.setup-verified';
const verificationPending = () => new QueryError('setup_pending', '展示助手尚未完成配置验收，请联系管理员。');

export function validateTurn(raw: unknown): Turn {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidRequest();
  const { history, question } = record(raw);
  if (typeof question !== 'string' || !question.trim() || [...question].length > 500 ||
      !Array.isArray(history) || history.length > 20 || history.length % 2) throw invalidRequest();
  return { question, history: history.map((message, index) => {
    const role = index % 2 === 0 ? 'user' : 'assistant';
    if (!message || message.role !== role || typeof message.text !== 'string' ||
        (role === 'user' && [...message.text].length > 500)) throw invalidRequest();
    return { role, text: message.text };
  }) };
}

async function readTurn(request: Request) {
  const tooLarge = () => new QueryError('request_too_large', '对话内容超过 16 KB。');
  if (Number(request.headers.get('content-length')) > maxBody) throw tooLarge();
  const reader = request.body?.getReader();
  if (!reader) throw invalidRequest();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBody) {
      void reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')); }
  catch { throw invalidRequest(); }
  return validateTurn(body);
}

function bounded<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  let cleanup = () => {};
  const interrupted = new Promise<never>((_, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    cleanup = () => signal.removeEventListener('abort', abort);
  });
  return Promise.race([task, interrupted]).finally(cleanup);
}

type RequestLog = { result: 'ok' | 'error'; duration_ms: number; tool_calls: number; reason: string | null };
type Logger = (entry: RequestLog) => void;
const logJson: Logger = entry => { console.log(JSON.stringify(entry)); };
const json = (body: object, status = 200, headers?: HeadersInit) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });

function loadShowcaseConfig(env: NodeJS.ProcessEnv) {
  const modelSource = env.MODEL_SOURCE?.trim() || 'chatgpt';
  const dataDir = env.AGENT_DATA_DIR?.trim() || '/data';
  if (env.CODEX_AUTH_FILE?.trim() || modelSource === 'api' && env.MODEL_API?.trim() === 'openai-codex-responses') throw noModel();
  if (!env.RELIQUARY_API_KEY?.trim()) {
    const modelConfigured = modelSource === 'chatgpt'
      ? readStoredCredential('openai-codex', join(dataDir, 'auth.json'))?.type === 'oauth'
      : Boolean(env.MODEL_API_KEY?.trim());
    if (!modelConfigured) throw noModel();
    throw new QueryError('reliquary_auth', 'Reliquary API 密钥未配置，请联系管理员。');
  }
  // The library ID is resolved through MCP before QueryTools is initialized.
  const config = loadConfig({ ...env, MODEL_SOURCE: modelSource, CODEX_AUTH_FILE: undefined, RELIQUARY_LIBRARY_IDS: 'pending',
    RELIQUARY_API_URL: env.RELIQUARY_API_URL?.trim() || 'http://app:8080/mcp',
    AGENT_DATA_DIR: dataDir, AGENT_TIMEOUT_MS: env.AGENT_TIMEOUT_MS || '60000' });
  if (new URL(config.apiURL).pathname === '/') config.apiURL += '/mcp';
  return config;
}

export async function createShowcase(env: NodeJS.ProcessEnv = process.env, log: Logger = logJson) {
  let config: ReturnType<typeof loadShowcaseConfig> | undefined;
  let configProblem = noModel();
  try { config = loadShowcaseConfig(env); }
  catch (error) {
    if (error instanceof QueryError && error.message === 'Invalid endpoint: RELIQUARY_API_URL') configProblem = mcpFailure(error);
    if (error instanceof QueryError && error.code === 'reliquary_auth') configProblem = error;
  }
  const selector = env.RELIQUARY_SHOWCASE_LIBRARY?.trim() || '';
  const setupId = env.SHOWCASE_AGENT_SETUP_ID;

  async function checkVerification() {
    if (setupId === undefined) return;
    if (!setupId || !config ||
        await readFile(join(config.dataDir, verificationFile), 'utf8').catch(() => '') !== setupId) {
      throw verificationPending();
    }
  }

  async function withSession<T>(
    signal: AbortSignal, run: (session: Awaited<ReturnType<typeof openSession>>) => T | Promise<T>, history?: Turn['history'],
  ): Promise<T> {
    if (!config) throw configProblem;
    const shelf = await openShelf(config, selector, signal).catch(error => {
      if (error instanceof QueryError && ['library_not_found', 'library_ambiguous', 'missing_tool', 'tool_contract_changed'].includes(error.code)) throw error;
      throw mcpFailure(error);
    });
    try {
      signal.throwIfAborted();
      const runtime = await modelRuntime(config, shelf.queries, { redactContext: true, authenticationError: modelAuthError })
        .catch(() => { throw noModel(); });
      try {
        const session = await openSession(config, shelf, runtime, signal, history);
        try { return await run(session); }
        finally { session.dispose(); }
      } finally {
        await runtime.settleCredentialWrites();
      }
    } finally {
      await shelf.queries.close().catch(() => {});
    }
  }

  try {
    await checkVerification();
    await withSession(new AbortController().signal, () => {});
  }
  catch (error) {
    if (!(error instanceof QueryError) || ![
      'setup_pending', 'model_unconfigured', 'reliquary_unavailable', 'reliquary_auth', 'library_not_found', 'library_ambiguous',
    ].includes(error.code)) throw error;
  }

  return {
    async handle(request: Request, onSuccessfulTool?: () => void) {
      const started = performance.now();
      const path = new URL(request.url).pathname;
      const expected = path === '/chat' ? 'POST' : path === '/chat/status' || path === '/health' ? 'GET' : undefined;
      const statusRequest = path === '/chat/status';
      let toolCalls = 0;
      let failure: string | null = null;
      let deadline: AbortSignal | undefined;
      try {
        if (!expected) {
          failure = 'not_found';
          return json({ error: '未找到请求路径。' }, 404);
        }
        if (request.method !== expected) {
          failure = 'method_not_allowed';
          return json({ error: '此路径不支持该请求方法。' }, 405, { Allow: expected });
        }
        if (path === '/health') return json({ ok: true });
        if (path === '/chat' && request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') {
          failure = 'cross_site';
          return json({ error: '展示助手拒绝跨站请求。' }, 403);
        }
        await checkVerification();
        deadline = AbortSignal.timeout(statusRequest ? 5_000 : config?.timeoutMs ?? 60_000);
        const signal = AbortSignal.any([deadline, request.signal]);
        if (statusRequest) {
          await bounded(withSession(signal, () => {}), signal);
          return json({ ready: true });
        }
        const turn = await bounded(readTurn(request), signal);
        const answer = withSession(signal, session => session.ask(turn.question, () => { toolCalls++; }, onSuccessfulTool), turn.history);
        return json(await bounded(answer, signal));
      } catch (error) {
        const problem = deadline?.aborted
          ? statusRequest ? mcpFailure(error) : new QueryError('timeout', '回答超时，请缩小问题范围后再试。')
          : error instanceof QueryError ? error
          : error instanceof Error && /Authentication failed|No API key/i.test(error.message)
            ? new QueryError('model_auth', modelAuthError) : down();
        failure = problem.code;
        const httpStatus = problem.code === 'invalid_request' ? 400 : problem.code === 'request_too_large' ? 413 : problem.code === 'timeout' ? 504 : 503;
        return json(statusRequest ? { ready: false, reason: problem.message } : { error: problem.message }, httpStatus);
      } finally {
        log({ result: failure ? 'error' : 'ok', duration_ms: Math.round(performance.now() - started), tool_calls: toolCalls, reason: failure });
      }
    },
  };
}

export async function verifyShowcase(env: NodeJS.ProcessEnv = process.env) {
  if (!env.SHOWCASE_AGENT_SETUP_ID) throw verificationPending();
  const marker = join(loadDataDir(env), verificationFile);
  await rm(marker, { force: true });
  // Use the same handlers as nginx, with the candidate visible only to this CLI process.
  const candidate = await createShowcase({ ...env, SHOWCASE_AGENT_SETUP_ID: undefined }, () => {});
  const status = record(await (await candidate.handle(new Request('http://showcase.internal/chat/status'))).json());
  if (status.ready !== true) throw new QueryError('check_status', String(status.reason ?? '展示助手未就绪。'));

  let usedShelf = false;
  const response = await candidate.handle(new Request('http://showcase.internal/chat', {
    method: 'POST', body: JSON.stringify({ question: '配置验收：请查询货架，列出一个当前型号；若货架为空，请说明。', history: [] }),
  }), () => { usedShelf = true; });
  const result = record(await response.json());
  if (!response.ok) throw new QueryError('check_answer', String(result.error ?? '展示助手未能回答。'));
  if (!usedShelf || typeof result.answer !== 'string' || !result.answer.trim()) {
    throw new QueryError('check_tool', '验收未成功调用货架工具并取得回答。');
  }
  await writeFile(marker, env.SHOWCASE_AGENT_SETUP_ID, { mode: 0o600 });
  try {
    const port = Number(env.AGENT_PORT ?? '8790');
    const response = await fetch(`http://127.0.0.1:${port}/chat/status`, {
      signal: AbortSignal.timeout(6_000),
    });
    const running = record(await response.json());
    if (!response.ok || running.ready !== true) {
      throw new QueryError('check_status', String(running.reason ?? '运行中的展示助手尚未就绪。'));
    }
  } catch (error) {
    await rm(marker, { force: true });
    if (error instanceof QueryError) throw error;
    throw new QueryError('check_status', '无法确认运行中的展示助手状态，请检查容器日志。');
  }
  return result.answer;
}

export function serve(app: Awaited<ReturnType<typeof createShowcase>>) {
  return createServer(async (incoming, outgoing) => {
    const abort = new AbortController();
    outgoing.on('close', () => abort.abort());
    try {
      const method = incoming.method || 'GET';
      const path = (incoming.url || '/').split('?')[0];
      const hasBody = method === 'POST' && path === '/chat';
      const chunks = incoming.iterator({ destroyOnReturn: false });
      const body = hasBody ? new ReadableStream<Uint8Array>({
        async pull(controller) {
          const chunk = await chunks.next();
          if (chunk.done) controller.close();
          else controller.enqueue(chunk.value);
        },
        async cancel() { await chunks.return?.(); },
      }) : undefined;
      const request = new Request('http://showcase.internal' + (path.startsWith('/') ? path : '/'), {
        method, headers: incoming.headers as HeadersInit, signal: abort.signal,
        // Keep the socket open for a 4xx response after the body reader stops.
        ...(body ? { body, duplex: 'half' as const } : {}),
      });
      const response = await app.handle(request);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
      if (!incoming.complete) incoming.resume();
    } catch {
      if (!outgoing.headersSent && !outgoing.destroyed) {
        outgoing.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        outgoing.end(JSON.stringify({ error: '请求格式无效。' }));
      }
    }
  });
}
