// 任务单 07：展示查询接口的合成快照。
export const asOf = '2026-11-30T12:00:00Z';
const productLine = { id: 'line-a', name: '示例产品线' };
export const overview = {
  library: { id: 'shelf-a', name: '展示库' }, as_of: asOf,
  regions: [{ key: 'eu', name: '欧洲' }],
  product_lines: [{ ...productLine, model_count: 3 }], model_total: 3,
};
export const found = {
  as_of: asOf, items: [
    { id: 'model-a', name: '型号 A', kind: 'model' },
    { ...productLine, kind: 'product_line' },
  ], truncated: true,
};
const model = {
  id: 'model-b', name: '型号 B', product_name: '示例产品', platform: '示例平台', product_line: productLine,
  current_stage: '量产', sale_statuses: [{ region: 'eu', region_name: '欧洲', status: 'GA', planned_eom: false,
    raw: '原写法', notes: '销售备注', conditional: true }],
  certifications: [{ standard_name: 'IEC 62619', region_name: '欧洲', status: 'obtained', origin: 'component' }],
};
export const queried = { as_of: asOf, total: 3, truncated: true, models: [{ ...model, checklist_gap_count: 1 }] };
export const detail = {
  as_of: asOf, model: {
    ...model, id: 'model-c', name: '型号 C',
    checklist: [{ name: '规格书', status: 'missing', status_label: '缺', gap: true, has_file: false }],
  },
};
