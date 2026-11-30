import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRedactor } from '../chat/output.js';
import { resolveLibrary, shelfArguments, projectShelf } from './shelf.js';
import { validateTurn } from './http.js';

import { asOf, conditions, demoLibrary, detail, modelNode, partNode, summary } from './fixtures.test-support.js';

const library = { id: 'shelf-id', name: '展示库', regions: [{ key: 'eu', name: '欧洲' }] };
const redact = createRedactor(['library-secret', 'model-secret']);

test('只解析开启货架的展示库，ID 优先，找不到或有歧义时失败', () => {
  const second = { ...demoLibrary, id: 'other-id', directory: 'shelf-id' };
  const rows = { libraries: [demoLibrary, second, { ...demoLibrary, id: 'disabled', shelf_enabled: false }] };
  assert.deepEqual(resolveLibrary(rows, 'shelf-id').library, library);
  assert.deepEqual(resolveLibrary(rows, 'public-shelf').library, library);
  assert.deepEqual(resolveLibrary({ libraries: [demoLibrary] }, '').library, library);
  assert.throws(() => resolveLibrary(rows, ''), { code: 'library_ambiguous' });
  assert.throws(() => resolveLibrary(rows, 'disabled'), { code: 'library_not_found' });
});

test('只接受展示字段对应的参数，且由宿主填入库 ID 和 summary', () => {
  assert.deepEqual(shelfArguments('shelf_find', { q: '型号', limit: 1, offset: 0 }, 'shelf-id'), {
    q: '型号', limit: 1, offset: 0, library_id: 'shelf-id',
  });
  const filter = { ancestor_id: 'line-a', sale_statuses: [{ region: 'eu', no_record: true }],
    certification: { standard: 'IEC 62619', no_region: true }, document_gaps: true };
  assert.deepEqual(shelfArguments('shelf_query', filter, 'shelf-id'), { ...filter, library_id: 'shelf-id', detail: 'summary' });
  for (const params of [
    { library_id: 'shelf-id' }, { libraries: ['shelf-id'] }, { library: 'public-shelf' }, { as_of: asOf },
    { part_id: 'part-x' }, { parameters: [] }, { composition: [] }, { facets: true }, { module_type: 'battery' },
    { detail: 'full' }, { certification: { progress: 'hidden' } }, { sale_statuses: [{ region: 'eu', conditions }] }, { limit: '2' },
  ]) assert.throws(() => shelfArguments('shelf_query', params, 'shelf-id'), { code: 'invalid_arguments' });
  assert.throws(() => shelfArguments('shelf_get', { node_id: 'model-a', combination: {} }, 'shelf-id'), { code: 'invalid_arguments' });
});

test('工具结果只输出展示接口白名单和分页元数据，并清除两种密钥', () => {
  const contract = JSON.parse(readFileSync(new URL('./showcase-fields.json', import.meta.url), 'utf8')) as Record<string, string[]>;
  const check = (value: object, type: string, extra: string[] = []) => {
    assert.ok(Object.keys(value).every(key => [...contract[type], ...extra].includes(key)), JSON.stringify(value));
  };
  const queried = projectShelf('shelf_query', summary, library, redact);
  assert.equal(queried.as_of, asOf);
  assert.equal(queried.total, 3);
  assert.equal(queried.truncated, true);
  assert.equal(queried.models?.length, 1);
  const got = projectShelf('shelf_get', detail, library, redact, {
    product_name: '所属产品', platform: '所属平台', product_line: { id: 'line-a', name: '产品线' },
  });
  for (const output of [queried, got]) {
    check(output, 'ShowcaseShelf', ['total', 'truncated']);
    check(output.library!, 'ShowcaseNamedEntity');
    output.regions!.forEach(region => check(region, 'ShowcaseRegion'));
    const [model] = output.models!;
    check(model, 'ShowcaseModel');
    if (model.product_line) check(model.product_line, 'ShowcaseNamedEntity');
    assert.equal(model.current_stage, '量产');
    assert.deepEqual(model.sale_statuses, [{ region: 'eu', region_name: '欧洲', status: 'GA', planned_eom: false,
      raw: '原写法 [已隐藏]', notes: '说明 [已隐藏]', conditional: true }]);
    model.sale_statuses?.forEach(row => check(row, 'ShowcaseSaleStatus'));
    assert.deepEqual(model.certifications, [{ standard_name: 'IEC 62619', status: 'obtained', region_name: '欧洲', origin: 'component' }]);
    model.certifications?.forEach(row => check(row, 'ShowcaseCertification'));
    model.checklist?.forEach(row => check(row, 'ShowcaseChecklistItem'));
    assert.doesNotMatch(JSON.stringify(output), /hidden-|part-x|隐藏部件|library-secret|model-secret|conditions|parameters|composition/);
  }
  assert.deepEqual(got.models?.[0].checklist, [{ name: '规格书', status: 'missing', status_label: '缺', gap: true, has_file: false }]);
  assert.deepEqual(got.models?.[0].product_line, { id: 'line-a', name: '产品线' });
  const line = projectShelf('shelf_get', { as_of: asOf, recorded: true, entity: {
    id: 'line-a', canonical_name: '产品线', kind: 'product_line',
  } }, library, redact);
  check(line, 'ShowcaseShelf');
  assert.deepEqual(line.product_lines, [{ id: 'line-a', name: '产品线' }]);
  line.product_lines?.forEach(item => check(item, 'ShowcaseNamedEntity'));
  for (const entity of [partNode, { ...modelNode, archived_at: asOf }, { ...modelNode, merged_into_id: 'other' }]) {
    assert.throws(() => projectShelf('shelf_get', { entity }, library, redact), { code: 'query_rejected' });
  }
});

test('访客问题按 Unicode 码点限制为 500 字，历史最多十个完整问答', () => {
  const history = Array.from({ length: 10 }, () => [{ role: 'user', text: '前一问' }, { role: 'assistant', text: '前一答' }]).flat();
  const turn = { history, question: '𠮷'.repeat(500) };
  assert.deepEqual(validateTurn(turn), turn);
  for (const bad of [{ ...turn, question: '𠮷'.repeat(501) }, { ...turn, history: [...history, ...history] },
    { ...turn, history: [{ role: 'system', text: '无效' }] }, { ...turn, question: '   ' }]) {
    assert.throws(() => validateTurn(bad), { code: 'invalid_request' });
  }
});


test('查找只返回型号和产品线候选，并用布尔值标记截断', () => {
  const line = { id: 'line-a', canonical_name: '产品线', kind: 'product_line' };
  const product = { ...line, id: 'product-a', kind: 'product' };
  const platform = { ...line, id: 'platform-a', kind: 'platform' };
  const items = [{ id: 'model-a', name: '型号 A', kind: 'model' }, { id: 'line-a', name: '产品线', kind: 'product_line' }];
  assert.deepEqual(projectShelf('shelf_find', {
    items: [modelNode, partNode, product, platform, line], total: 5, truncated: false, as_of: asOf,
  }, library, redact), { items, truncated: true });
  for (const truncated of [false, true]) {
    assert.deepEqual(projectShelf('shelf_find', {
      items: [modelNode, line], total: 2, truncated,
    }, library, redact), { items, truncated });
  }
});

test('详情将未记录的展示节点和非展示类别统一视为查不到', () => {
  for (const kind of ['product', 'platform', 'part', 'document_requirement', 'certification']) {
    assert.throws(() => projectShelf('shelf_get', {
      entity: { ...modelNode, kind }, recorded: true, as_of: asOf,
    }, library, redact), { code: 'query_rejected' });
  }
  for (const kind of ['product_line', 'model']) {
    assert.throws(() => projectShelf('shelf_get', {
      entity: { ...modelNode, kind }, recorded: false, as_of: asOf,
    }, library, redact), { code: 'query_rejected' });
  }
});
