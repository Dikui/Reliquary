// 任务单 02：真实 MCP 响应形状，故意夹带展示页以外的数据。
export const demoLibrary = { id: 'shelf-id', directory: 'public-shelf', name: '展示库', shelf_enabled: true,
  shelf_config: { regions: [{ key: 'eu', name: '欧洲', aliases: ['内部区域别名'] }], parsers: [] as { authorization: string }[] } };
export const modelNode = { id: 'model-a', canonical_name: '型号 A', kind: 'model', library_id: 'shelf-id' };
export const partNode = { id: 'part-x', canonical_name: '隐藏部件', kind: 'part', library_id: 'shelf-id' };
export const asOf = '2026-11-30T12:00:00Z';
export const conditions = [{ module_type: 'battery', part_ids: ['part-x'] }];
export const sale = { region: 'eu', status: 'GA', planned_eom: false, raw: '原写法 library-secret', notes: '说明 model-secret', conditions };
export const certificate = { standard_name: 'IEC 62619', status: 'obtained', region_name: '欧洲', origin: 'component',
  certification: { owner_id: 'hidden-owner', progress: 'hidden-progress', cloud_url: 'https://hidden.example/file' } };
export const detail = { entity: { ...modelNode, description: 'hidden-description' }, as_of: asOf, recorded: true,
  facts: [{ field: 'belongs_to', value: { object_id: 'product-a' }, evidence: { operation_log_id: 'hidden-log' } }],
  shelf: { current_stage: '量产', stage_owner_id: 'hidden-owner', sale_statuses: [sale], certifications: [certificate],
    checklist: [{ requirement: { canonical_name: '规格书' }, status: 'missing', status_label: '缺', gap: true, has_file: false,
      document: { cloud_url: 'https://hidden.example/file' }, owner_id: 'hidden-owner', conditions }],
    composition: [{ parts: [partNode] }], parameters: { energy: 100 }, other_documents: [] } };
export const summary = { as_of: asOf, total: 3, truncated: true, items: [{ entity: modelNode, current_stage: '量产',
  facts: [{ field: 'sale_statuses', value: sale, conditions, evidence: { recorded_at: 'hidden-recorded-at', snapshot_id: 'hidden-snapshot' } },
    { field: 'certification', value: certificate, origin: 'component', region_name: '欧洲' },
    { field: 'energy', value: 100 }] }, { entity: partNode }] };

