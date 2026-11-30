import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { QueryError, record, redactValue } from '../chat/output.js';

export const SHELF_TOOLS = ['shelf_find', 'shelf_query', 'shelf_get'] as const;
export type ShelfTool = typeof SHELF_TOOLS[number];
const closed = { additionalProperties: false };
const text = (description: string) => Type.String({ description });
const page = {
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: '默认 50' })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
};

export const shelfSchemas = {
  shelf_find: Type.Object({ q: Type.String({ minLength: 1, maxLength: 512, description: '名称、别名或代码中的字面文本' }), ...page }, closed),
  shelf_query: Type.Object({
    ancestor_id: Type.Optional(Type.String({ minLength: 1, description: '产品线节点 ID' })),
    sale_statuses: Type.Optional(Type.Array(Type.Object({
      region: Type.Optional(text('区域键')),
      status: Type.Optional(text('销售状态，例如 GA、DEV、Planning、EOM、待定')),
      planned_eom: Type.Optional(Type.Boolean()),
      no_record: Type.Optional(Type.Boolean({ description: '无状态记录，不能与 status 或 planned_eom 同用' })),
    }, closed))),
    certification: Type.Optional(Type.Object({
      standard: Type.Optional(text('认证标准名')),
      region: Type.Optional(text('区域键')),
      status: Type.Optional(text('认证状态，例如 obtained、in_progress、not_started')),
      no_region: Type.Optional(Type.Boolean({ description: '只查不分地区的认证，不能与 region 同用' })),
    }, closed)),
    document_gaps: Type.Optional(Type.Boolean({ description: '为 true 时只查有资料缺项的型号' })),
    ...page,
  }, closed),
  shelf_get: Type.Object({ node_id: Type.String({ minLength: 1, description: '已选定的型号或产品线 ID' }) }, closed),
};

export function shelfArguments(name: ShelfTool, args: unknown, libraryId: string) {
  if (!Value.Check(shelfSchemas[name], args)) {
    throw new QueryError('invalid_arguments', '工具参数不符合展示货架查询范围');
  }
  return { ...args, library_id: libraryId, ...(name === 'shelf_query' ? { detail: 'summary' } : {}) };
}

type Named = { id: string; name: string };
type Region = { key: string; name: string };
export type Library = Named & { regions: Region[] };
const row = (input: unknown) => input && typeof input === 'object' && !Array.isArray(input)
  ? input as Record<string, unknown> : {};
const rows = (input: unknown) => Array.isArray(input) ? input.map(row) : [];
const string = (input: unknown) => typeof input === 'string' ? input : '';
const bool = (input: unknown) => typeof input === 'boolean' ? input : undefined;

export function resolveLibrary(raw: unknown, selector: string) {
  const libraries = record(raw).libraries;
  if (!Array.isArray(libraries)) throw new QueryError('invalid_response', '未能读取 Reliquary 库列表');
  const enabled = rows(libraries).filter(item => item.shelf_enabled === true && string(item.id));
  const exact = selector ? enabled.filter(item => item.id === selector) : [];
  const candidates = exact.length ? exact : enabled.filter(item => !selector || item.directory === selector);
  if (!candidates.length) throw new QueryError('library_not_found', '未找到已开启货架的展示库，请检查 RELIQUARY_SHOWCASE_LIBRARY。');
  if (candidates.length !== 1) throw new QueryError('library_ambiguous', '存在多个候选展示库，请配置 RELIQUARY_SHOWCASE_LIBRARY。');
  const source = candidates[0];
  const library: Library = { id: string(source.id), name: string(source.name), regions: rows(row(source.shelf_config).regions)
    .filter(region => string(region.key)).map(region => ({ key: string(region.key), name: string(region.name) })) };
  return { library, source };
}

const kinds = ['product_line', 'platform', 'product', 'model'];
export function shelfNode(raw: unknown, library: Library) {
  const entity = row(raw);
  const id = string(entity.id);
  const kind = string(entity.kind);
  if (!id || !kinds.includes(kind) || entity.archived_at || entity.merged_into_id ||
      (entity.library_id !== undefined && entity.library_id !== library.id)) return;
  return { id, name: string(entity.canonical_name), kind };
}

function visibleNode(raw: unknown, library: Library) {
  const node = shelfNode(raw, library);
  if (node?.kind === 'model' || node?.kind === 'product_line') return node;
}

export function nodeNotFound() {
  return new QueryError('query_rejected', '展示货架中查不到该节点。');
}

export function parentId(raw: unknown) {
  return string(row(rows(row(raw).facts).find(fact => fact.field === 'belongs_to')?.value).object_id);
}

export type Hierarchy = { product_name?: string; platform?: string; product_line?: Named };

function publicModel(raw: unknown, library: Library, hierarchy?: Hierarchy) {
  const item = row(raw);
  const node = visibleNode(item.entity, library);
  if (node?.kind !== 'model') return;
  const shelf = row(item.shelf);
  const facts = rows(item.facts);
  const regionName = (key: unknown) => library.regions.find(region => region.key === key)?.name ?? string(key);
  const statuses = Array.isArray(shelf.sale_statuses) ? rows(shelf.sale_statuses)
    : facts.filter(fact => fact.field === 'sale_statuses').map(fact => row(fact.value));
  const certs: Record<string, unknown>[] = Array.isArray(shelf.certifications) ? rows(shelf.certifications)
    : facts.filter(fact => fact.field === 'certification').map(fact => ({
      ...row(fact.value), region_name: fact.region_name, origin: fact.origin,
    }));
  return {
    id: node.id, name: node.name, ...hierarchy,
    current_stage: string(shelf.current_stage ?? item.current_stage),
    ...(Array.isArray(shelf.sale_statuses) || statuses.length ? { sale_statuses: statuses.map(status => ({
      region: string(status.region), region_name: regionName(status.region),
      status: string(status.status), raw: string(status.raw), notes: string(status.notes),
      planned_eom: bool(status.planned_eom) ?? false, conditional: rows(status.conditions).length > 0,
    })) } : {}),
    ...(Array.isArray(shelf.checklist) ? { checklist: rows(shelf.checklist).map(item => ({
      name: string(row(item.requirement).canonical_name), status: string(item.status),
      status_label: string(item.status_label), gap: bool(item.gap) ?? false, has_file: bool(item.has_file) ?? false,
    })) } : {}),
    ...(Array.isArray(shelf.certifications) || certs.length ? { certifications: certs.map(cert => ({
      standard_name: string(cert.standard_name), status: string(cert.status),
      region_name: string(cert.region_name) || regionName(cert.region), origin: string(cert.origin),
    })) } : {}),
  };
}

type Projection = {
  library?: Named;
  regions?: Region[];
  as_of?: string;
  total?: number;
  truncated?: boolean;
  items?: NonNullable<ReturnType<typeof visibleNode>>[];
  product_lines?: Named[];
  models?: NonNullable<ReturnType<typeof publicModel>>[];
};

export function projectShelf(name: ShelfTool, raw: unknown, library: Library, redact: (value: string) => string, hierarchy?: Hierarchy): Projection {
  const input = record(raw);
  if (name === 'shelf_find') {
    const candidates = rows(input.items);
    const items = candidates.flatMap(entity => visibleNode(entity, library) ?? []);
    return redactValue({ items, truncated: input.truncated === true || items.length < candidates.length }, redact);
  }
  const asOf = string(input.as_of);
  const projection: Projection = {
    library: { id: library.id, name: library.name }, regions: library.regions,
    ...(asOf ? { as_of: asOf } : {}),
    ...(typeof input.total === 'number' ? { total: input.total } : {}),
    ...(typeof input.truncated === 'boolean' ? { truncated: input.truncated } : {}),
  };
  if (name === 'shelf_query') {
    projection.models = rows(input.items).flatMap(item => publicModel(item, library) ?? []);
  } else {
    const node = visibleNode(input.entity, library);
    if (!node || input.recorded !== true) throw nodeNotFound();
    if (node.kind === 'model') projection.models = [publicModel(input, library, hierarchy)!];
    else if (node.kind === 'product_line') projection.product_lines = [{ id: node.id, name: node.name }];
  }
  // The projection contains only declared fields and scalar values.
  return redactValue(projection, redact);
}
