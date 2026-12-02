# 0032 MCP 库列表与单库配置分开读取

Status: accepted
日期：2026-12-01

## 决策

`list_libraries` 用于选库。每个库只返回 `id`、`name`、`directory`、`description`、`entry_count`、`shelf_enabled`、`content_types`，其中 `content_types` 是名称数组。测评实例的 35 个库曾返回约 8 万字的列表文本，客户端截断后影响了跨资料回答。

需要配置时调用只读的 `get_library`。参数 `library` 复用 `ingest` 的选择规则，去掉首尾空白后按库 ID 或英文目录名匹配。返回字段如下。

| 字段 | 用途 |
|---|---|
| `id`、`name`、`directory`、`description`、`entry_count`、`shelf_enabled` | 确认所选库及其说明、资料数量和货架状态。 |
| `collect_content`、`exclude_content`、`deduplication_rule`、`source_evidence_rule`、`review_criteria` | 给收录和复核流程提供范围、去重与来源依据。`collect_content` 沿用库说明，`exclude_content` 沿用旧审核标准。旧审核标准与来源依据规则仅供读取。 |
| `content_types`、`relation_types`、`document_relation_types` | 查看完整类型定义，支持检索和解释关系。`content_types` 在详情中保留名称、顺序、启用和图谱标记。 |
| `entity_mode`、`entity_schema`（`kinds`、`fields`）、`product_library_ids` | 识别实体维护方式和关联产品库。货架流程读取类别与字段键，货架建档读取字段适用产品线和单位，聊天 Agent 用字段定义投影属性和参数。 |
| `shelf_config`（`regions`、`markets`、`stages`、`module_types`、`standards`、`checklist_markets_by_region`） | 提供货架查询、建档和导入所需的配置值，保留键、名称、别名及顺序。导入方案、文件大小限制和维护所需的库更新时间由 `shelf_guide` 提供。 |
| `feed_enabled` | 供关注动态流程判断所选库是否启用动态。 |

## 取舍与验证

单库详情按字段显式投影。模型 ID、模型层级、分块、索引、提示词、时间戳、空间与创建人标识、颜色、处理中计数等留在内部库对象。各库共用的收录字段由 `ingest` 参数说明提供。详情不包含解析器配置，货架变更集等其他 MCP 响应里的解析器配置也会去掉 `authorization` 与完整 URL，避免 URL 查询参数带出凭据。HTTP 仍使用现有序列化。

MCP 的 `configure_shelf`（含变更集的 replacement）在提交 `shelf_config` 时，若 `parsers`、`default_parser`、`parser_rules` 三个键均省略，沿用库里当前的整组解析器设置。出现任一键即按提交内容替换整组，并执行原有校验。`max_file_bytes` 独立处理，省略时保留当前值，显式提交时采用给定值。其余货架字段仍须整份提交。Agent 因此可用 `get_library` 读取业务字段并更新货架，解析器凭据既留在服务端，也不会因业务配置更新而丢失。

技能包按 [ADR 0026](0026-agent-skill-single-source.md) 提供统一规则。聊天 Agent 启动时从列表建立 ID 和目录映射，再按已配置的库读取详情以投影参数。聊天状态迁移仍只校验 ID 和目录，本地 Pi 的连接检查仍只要求列表调用成功。核对了 `skills/reliquary/`、`agents/chat/`、`agents/showcase/` 与 `scripts/agent-local.py` 的调用，展示代理没有直接解析库字段。

测试经 MCP 调用验证列表字段和 35 库文本不超过 10,000 字符，验证详情的两种选库方式、找不到库的错误及两个工具的文本和结构化结果均不含凭据。工具名沿用 ADR 0026 的一致性检查。

## 货架查询输出

批量选型时，型号元数据与逐条事实的审计字段会占用上下文。默认 `shelf_query` 在 MCP 输出层投影 summary，保留型号身份、描述、当前阶段、匹配条件及命中事实，业务时间只取顶层 `as_of`。`evidence` 只保留原样的 `source`，日志、快照、时间及修订号可对选中型号用 `shelf_get` 读取。认证事实继续提供认证实体 ID 以便去重。投影仍经过 MCP 通用的字段处理与凭据裁剪，`detail=full` 沿用完整响应。共享服务与 HTTP 响应继续使用原字段。

`shelf_guide` 增加 `scope=query`，提供筛选所需的字段、产品线及配置值，省去补充规范、导入和资料要求相关的数据。省略 `scope` 或使用 `scope=full` 可继续读取维护所需的全量指南，附上 `node_id` 可读取节点缺口。查询范围必须省略 `node_id`。
