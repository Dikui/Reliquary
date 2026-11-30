import { QueryError } from '../chat/output.js';
import { createShowcase, serve } from './http.js';

try {
  const port = Number(process.env.AGENT_PORT ?? '8790');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new QueryError('invalid_port', '展示助手监听端口无效。');
  const app = await createShowcase();
  const server = serve(app);
  server.on('error', () => {
    console.error(JSON.stringify({ result: 'error', reason: 'listen_failed', message: '展示助手无法监听端口。' }));
    process.exitCode = 1;
    void app.close();
  });
  server.listen(port, '0.0.0.0');
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      server.close(() => { void app.close(); });
    });
  }
} catch (error) {
  console.error(JSON.stringify({ result: 'error', reason: error instanceof QueryError ? error.code : 'startup_failed',
    message: error instanceof QueryError ? error.message : '展示助手启动失败。' }));
  process.exitCode = 1;
}
