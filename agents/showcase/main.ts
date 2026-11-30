import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { QueryError } from '../chat/output.js';
import { createShowcase, serve, verifyShowcase } from './http.js';
import { loginShowcase } from './login.js';

async function main() {
  if (process.argv[2] === '--login') {
    const terminal = stdin.isTTY ? createInterface({ input: stdin, output: stdout }) : undefined;
    const timeoutMs = 10 * 60_000;
    try {
      await loginShowcase({
        signal: AbortSignal.timeout(timeoutMs),
        prompt: prompt => terminal?.question(`${prompt.message} `, { signal: prompt.signal })
          ?? delay(timeoutMs, '', { signal: prompt.signal }),
        notify: event => {
          if (event.type === 'auth_url') console.log(event.url);
          else if (event.type === 'device_code') console.log(`${event.verificationUri}\n${event.userCode}`);
          else console.log(event.message);
        },
      });
      console.log('展示助手的 ChatGPT 登录完成，凭据已保存至助手数据卷。');
    } finally {
      terminal?.close();
    }
    return;
  }
  if (process.argv[2] === '--check') {
    const answer = await verifyShowcase();
    console.log('展示助手验收通过，货架工具回答：' + answer);
    return;
  }
  const port = Number(process.env.AGENT_PORT ?? '8790');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new QueryError('invalid_port', '展示助手监听端口无效。');
  const app = await createShowcase({ ...process.env, SHOWCASE_AGENT_SETUP_ID: process.env.SHOWCASE_AGENT_SETUP_ID ?? '' });
  const server = serve(app);
  server.on('error', () => {
    console.error(JSON.stringify({ result: 'error', reason: 'listen_failed', message: '展示助手无法监听端口。' }));
    process.exitCode = 1;
  });
  server.listen(port, '0.0.0.0');
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      server.close();
    });
  }
}

try {
  await main();
} catch (error) {
  console.error(JSON.stringify({ result: 'error', reason: error instanceof QueryError ? error.code : 'startup_failed',
    message: error instanceof QueryError ? error.message : '展示助手启动失败。' }));
  process.exitCode = 1;
}
