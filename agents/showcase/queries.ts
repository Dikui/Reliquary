import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type, type Static, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { Agent } from 'undici';
import { QueryError, record } from '../chat/output.js';

export const SHOWCASE_TOOLS = ['showcase_overview', 'showcase_find', 'showcase_query', 'showcase_model'] as const;

const closed = { additionalProperties: false };
const region = Type.Optional(Type.String({ description: '展示地区键' }));
const schemas = {
  showcase_overview: Type.Object({}, closed),
  showcase_find: Type.Object({
    q: Type.String({ minLength: 1, description: '名称、别名或代码' }),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: '默认 20' })),
  }, closed),
  showcase_query: Type.Object({
    product_line_id: Type.Optional(Type.String({ description: '展示产品线 ID' })),
    sale_statuses: Type.Optional(Type.Array(Type.Object({
      region,
      status: Type.Optional(Type.String({ description: '展示中的销售状态' })),
      planned_eom: Type.Optional(Type.Boolean()),
      no_record: Type.Optional(Type.Boolean({ description: '筛选无销售状态记录的型号' })),
    }, closed))),
    certification: Type.Optional(Type.Object({
      standard: Type.Optional(Type.String({ description: '精确匹配展示中的认证标准名' })),
      region: Type.Optional(Type.String({ description: '认证本身的适用地区键，与销售地区不同；访客没问认证适用地区时不要填' })),
      status: Type.Optional(Type.String({ description: '展示中的认证状态' })),
    }, closed)),
    document_gaps: Type.Optional(Type.Boolean()),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: '默认 50' })),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
  }, closed),
  showcase_model: Type.Object({ id: Type.String({ minLength: 1, description: '展示型号 ID' }) }, closed),
};

// The model may use a configured environment proxy. Keep showcase requests on the internal route.
const direct = new Agent();

export const showcaseUnavailable = () => new QueryError('showcase_unavailable', '展示数据暂时不可用，请稍后再试。');

export function showcaseQueries(origin: string) {
  const unavailable = showcaseUnavailable;
  let base: URL;
  try { base = new URL(origin); }
  catch { throw unavailable(); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
    base.pathname !== '/' || base.search || base.hash) throw unavailable();

  async function read(path: string, signal: AbortSignal, body?: unknown) {
    const url = new URL('/api/v1/showcase/' + path, base);
    const init = {
      signal, dispatcher: direct, redirect: 'error' as const,
      ...(body === undefined ? {} : {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }),
    };
    let response: Response;
    let text: string;
    try {
      signal.throwIfAborted();
      response = await fetch(url, init);
      text = await response.text();
    } catch {
      signal.throwIfAborted();
      throw unavailable();
    }
    if (!response.ok) {
      if (response.status === 404) {
        let code: unknown;
        try { code = record(JSON.parse(text)).error; } catch {}
        if (code === 'showcase_library_not_found') throw new QueryError('library_not_found', '未找到展示库，请联系管理员。');
        if (path.startsWith('models/')) throw new QueryError('model_not_found', '展示货架中查不到该型号。');
      }
      if (response.status === 409) throw new QueryError('library_ambiguous', '存在多个候选展示库，请联系管理员。');
      if (response.status === 400 || response.status === 413) {
        throw new QueryError('query_rejected', '展示查询参数无效，请核对条件或缩小查询范围。');
      }
      throw unavailable();
    }
    try { return { text, data: record(JSON.parse(text)) }; }
    catch { throw unavailable(); }
  }

  const overview = (signal: AbortSignal) => read('overview', signal);
  return {
    overview,
    tools(signal: AbortSignal, onResult: (data: Record<string, unknown>) => void, onFailure: (error: QueryError) => void) {
      function tool<T extends TSchema>(name: typeof SHOWCASE_TOOLS[number], description: string, parameters: T,
        call: (args: Static<T>) => ReturnType<typeof read>): ToolDefinition<T> {
        return {
          name, label: name, description, parameters,
          prepareArguments(args) {
            // Check original arguments before Pi can coerce their types.
            if (!Value.Check(parameters, args)) {
              throw new QueryError('invalid_arguments', '工具参数不符合展示查询契约。');
            }
            return args;
          },
          async execute(_id, args) {
            try {
              const { text, data } = await call(args);
              onResult(data);
              return { content: [{ type: 'text', text }], details: data };
            } catch (error) {
              signal.throwIfAborted();
              const problem = error instanceof QueryError ? error : unavailable();
              onFailure(problem);
              return { content: [{ type: 'text', text: problem.message }], details: {}, isError: true };
            }
          },
        };
      }

      return [
        tool('showcase_overview', '一次取得展示地区键、全部产品线及各线的型号数与型号总数。',
          schemas.showcase_overview, () => overview(signal)),
        tool('showcase_find', '按名称、别名或代码查找展示货架上的型号和产品线。',
          schemas.showcase_find, ({ q, limit }) => {
            const params = new URLSearchParams({ q });
            if (limit !== undefined) params.set('limit', String(limit));
            return read('find?' + params, signal);
          }),
        tool('showcase_query', '按展示产品线、地区销售状态、认证及资料缺项筛选型号，返回型号摘要及分页信息。',
          schemas.showcase_query, args => read('query', signal, args)),
        tool('showcase_model', '按型号 ID 查询展示详情，包括层级、销售状态、资料清单和认证。',
          schemas.showcase_model, ({ id }) => {
            if (/^\.{1,2}$|[/\\%]/.test(id)) throw new QueryError('invalid_arguments', '型号 ID 格式无效。');
            return read('models/' + encodeURIComponent(id), signal);
          }),
      ];
    },
  };
}
