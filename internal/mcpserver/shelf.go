package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"reliquary/internal/application/service"
	apperrors "reliquary/internal/errors"
	"reliquary/internal/maintenanceops"
	"reliquary/internal/types"
	"reliquary/internal/types/interfaces"
	"reliquary/skills"
)

const shelfExpertNotice = "货架专家只依据 Reliquary 返回的内容作答，不联网检索；目标不清晰时先给货架概况和需要用户选择的条件，不自编前提，未锁定时不排序、不分优先与备选；客户话术不超出记录含义。须注明来源与数据时点，说明适用条件、来自部件和来自上层；GA 不代表可销售或认证齐全；报告总数并说明截断；同名且影响答案时先澄清；无记录说“货架中没有记录”。先读 reliquary_guide 的 shelf-expert 流程。"

type shelfFindInput struct {
	LibraryID string `json:"library_id"`
	types.ShelfFindRequest
}

type shelfGetInput struct {
	LibraryID   string            `json:"library_id"`
	NodeID      string            `json:"node_id"`
	Combination map[string]string `json:"combination,omitempty"`
	AsOf        string            `json:"as_of,omitempty"`
}

type shelfQueryInput struct {
	LibraryID     string                   `json:"library_id"`
	AsOf          string                   `json:"as_of,omitempty"`
	Certification *shelfCertificationInput `json:"certification,omitempty"`
	types.ShelfQueryRequest
}

type shelfCertificationInput struct {
	Standard string `json:"standard,omitempty"`
	Progress string `json:"progress,omitempty"`
	Region   string `json:"region,omitempty"`
	Status   string `json:"status,omitempty"`
	NoRegion bool   `json:"no_region,omitempty"`
}

func shelfReadTime(value string) (*time.Time, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return nil, nil
	}
	at, err := time.Parse(time.RFC3339, value)
	if err != nil {
		return nil, fmt.Errorf("invalid as_of: %w", err)
	}
	return &at, nil
}

func (in shelfGetInput) readOptions() (types.ShelfReadOptions, error) {
	at, err := shelfReadTime(in.AsOf)
	if err != nil {
		return types.ShelfReadOptions{}, err
	}
	options := types.ShelfReadOptions{AsOf: at}
	for module, partID := range in.Combination {
		if partID = strings.TrimSpace(partID); partID != "" {
			if options.Combination == nil {
				options.Combination = make(map[string]string, len(in.Combination))
			}
			options.Combination[module] = partID
		}
	}
	return options, nil
}

func (in shelfQueryInput) queryRequest() (types.ShelfQueryRequest, error) {
	request := in.ShelfQueryRequest
	at, err := shelfReadTime(in.AsOf)
	if err != nil {
		return request, err
	}
	request.AsOf = at
	request.AncestorID = strings.TrimSpace(request.AncestorID)
	request.PartID = strings.TrimSpace(request.PartID)
	request.Detail = strings.TrimSpace(request.Detail)
	request.SaleStatuses = nil
	for _, filter := range in.SaleStatuses {
		filter.Region = strings.TrimSpace(filter.Region)
		filter.Status = strings.TrimSpace(filter.Status)
		if filter != (types.ShelfStatusFilter{}) {
			request.SaleStatuses = append(request.SaleStatuses, filter)
		}
	}
	request.Parameters = nil
	for _, filter := range in.Parameters {
		filter.Field = strings.TrimSpace(filter.Field)
		if filter != (types.ShelfParameterFilter{}) {
			request.Parameters = append(request.Parameters, filter)
		}
	}
	request.Composition = nil
	for _, filter := range in.Composition {
		filter.ModuleType = strings.TrimSpace(filter.ModuleType)
		for index, partID := range filter.PartIDs {
			filter.PartIDs[index] = strings.TrimSpace(partID)
		}
		if filter.ModuleType != "" || slices.ContainsFunc(filter.PartIDs, func(id string) bool { return id != "" }) {
			request.Composition = append(request.Composition, filter)
		}
	}
	request.Certification = nil
	if in.Certification != nil {
		certification := in.Certification
		region := strings.TrimSpace(certification.Region)
		if certification.NoRegion && region != "" {
			return request, apperrors.NewBadRequestError("certification.no_region cannot be combined with a nonblank certification.region")
		}
		filter := types.ShelfCertificationFilter{
			Standard: strings.TrimSpace(certification.Standard),
			Status:   strings.TrimSpace(certification.Status),
		}
		if region != "" || certification.NoRegion {
			filter.Region = &region
		}
		if progress := strings.TrimSpace(certification.Progress); progress != "" {
			filter.Progress = &progress
		}
		if filter != (types.ShelfCertificationFilter{}) {
			request.Certification = &filter
		}
	}
	return request, nil
}

type shelfSubmitInput struct {
	LibraryID   string                 `json:"library_id"`
	ChangesetID string                 `json:"changeset_id,omitempty"`
	Revision    int64                  `json:"revision,omitempty"`
	Source      *types.OperationSource `json:"source,omitempty"`
	Operations  []types.ShelfOperation `json:"operations,omitempty"`
	Confirmed   bool                   `json:"confirmed,omitempty"`
	Decisions   []types.ShelfDecision  `json:"decisions,omitempty"`
}

func registerShelfQueryTool(server *mcp.Server, query func(context.Context, string, types.ShelfQueryRequest) (*types.ShelfQueryResult, error)) {
	addTool(server, "shelf_query", mcp.ToolAnnotations{ReadOnlyHint: true}, "结构化筛选或按部件、认证标准反查型号，所有筛选须由同一可行组合满足。返回 items、分页前型号数 total、truncated、as_of、detail。"+
		"带 certification 条件时另返回 certification_total，按认证实体 ID 去重统计分页前命中全部筛选的认证，共用认证只计一次。只问数量时传 limit=1，型号数读 total，认证条数读 certification_total。"+
		"matching_conditions 外层为或，内层为且。truncated=true 表示本次未覆盖全部结果，非首页也为 true；offset 加本页条数小于 total 时才有下一页。"+
		"参数字段键和产品线 ID 用 shelf_guide 的 scope=query 读取。"+
		"默认 detail=summary，每项返回 entity（id、canonical_name、kind、kind_label、description，非空 code，存在与 canonical_name 不同的别名才返回 aliases）、current_stage、recorded、partial_options、matching_conditions 和本次筛选命中的 facts。matching_conditions 的条件组全为空时省略。"+
		"每条事实返回 field、value、conditions、partial_options、origin、origin_label 和 evidence.source；非空时返回 relation_id、region_name，entity_id 仅在非空且不同于型号 ID 时返回。逐条列出认证时按 total 翻页，读取 field=certification 的事实，按 entity_id 去重，使用 value.standard_name 和 origin_label。需要来源日志、快照、生效或记录时间、修订号时，对选中型号用 shelf_get。"+
		"目标模糊需要追问时传 facets=true 与 limit=1，按全部命中型号返回区域状态、部件、参数范围和认证的型号数，用作追问选项；计数不保证与其他条件在同一组合下成立，用户选定后重新筛选并以 total 为准。可选字符串去首尾空白后为空等同省略，全空筛选项忽略。"+shelfExpertNotice+externalContentNotice,
		object(map[string]any{
			"library_id": text("已开启货架的库 ID，必填"), "ancestor_id": text("产品线、平台或产品名称 ID，限定其下属型号"),
			"sale_statuses": map[string]any{"type": "array", "description": "区域状态筛选，各项取交集；每项至少给 region、status、planned_eom、no_record 之一", "items": object(map[string]any{
				"region":      text("区域键，取 shelf_guide 的 scope=query 返回的 values.regions[].key（如 jp）；省略表示任一区域"),
				"status":      text("状态：GA、DEV、Planning、EOM、待定；省略或空表示任一状态"),
				"planned_eom": boolean("true 只查标记计划退市的状态，false 排除计划退市"),
				"no_record":   boolean("true 查该区域没有状态记录的型号，省略 region 时查所有区域都没有记录的型号；不能与 status、planned_eom 同用，无记录不等于待定"),
			})},
			"parameters": map[string]any{"type": "array", "description": "结构化数值参数筛选，各项取交集。按闭区间相交匹配：记录 [9,54] 会命中 min=50，不代表保证达到 50，须核对返回值；只匹配结构化参数，描述和正文中的数值不参与筛选。按 min/max 筛选时响应带 parameter_missing：满足其他筛选但该字段无结构化取值、因而未计入结果的型号数", "items": object(map[string]any{"field": text("本库参数字段键，非空筛选项必填"), "min": map[string]any{"type": "number"}, "max": map[string]any{"type": "number"}, "missing": boolean("true 查该字段所属产品线内没有结构化取值的型号（即 facets 的 missing），不能与 min、max 同用；这些型号的数值可能写在描述或正文中")})},
			"part_id":    text("反查使用此部件的型号"),
			"composition": map[string]any{"type": "array", "description": "各部件类型条件取交集，同一部件类型的部件集合内任选其一；非空筛选项须填写部件类型键和部件 ID 列表", "items": object(map[string]any{
				"module_type": text("本库部件类型键"), "part_ids": stringArray("允许的本库部件 ID"),
			})},
			"certification": object(map[string]any{
				"standard": text("标准配置键、规范名或明确别名"), "progress": text("进度原文"),
				"region":    text("配置区域键，省略或空表示不限地区；只查不分地区的认证用 no_region"),
				"no_region": boolean("true 只查不分地区的认证，不能与非空 region 同用"),
				"status":    text("认证状态：" + strings.Join(types.ShelfCertificationStatuses(), "、") + "。date_conflict 按本地当天判断，其余状态按 as_of 的本地日期判断"),
			}),
			"document_gaps": boolean("只查有资料缺口（清单行 gap=true）的型号，默认 false；未设阶段时缺文件和只有初稿都算缺口，设了阶段时只算已到期未交；0 条不等于资料齐全"), "as_of": text("业务时间，RFC3339，省略或空为当前时间"),
			"detail": text("返回详略，省略或空默认为 summary；full 返回每个型号的完整详情，体积大，仅在确需逐项资料清单时少量使用"),
			"facets": boolean("true 时额外返回 facets：在全部命中型号上统计 sale_statuses（区域、状态、型号数、只对部分选配成立的型号数）、composition（部件及型号数）、parameters（有结构化值的型号数、缺失数、最小值与最大值）、certifications（标准、进度、区域及型号数）；默认 false"),
			"limit":  integer("默认 50，最大 100", 1, 100), "offset": integer("跳过条数，默认 0", 0, 0),
		}, "library_id"), func(ctx context.Context, in shelfQueryInput) (any, error) {
			request, err := in.queryRequest()
			if err != nil {
				return nil, err
			}
			result, err := query(ctx, in.LibraryID, request)
			if err != nil {
				return nil, err
			}
			if result.Detail == types.ShelfQueryDetailSummary {
				return projectShelfQuerySummary(result), nil
			}
			return result, nil
		})
}

type shelfQuerySummaryEntity struct {
	ID            string   `json:"id"`
	CanonicalName string   `json:"canonical_name"`
	Kind          string   `json:"kind"`
	KindLabel     string   `json:"kind_label"`
	Description   string   `json:"description"`
	Code          string   `json:"code,omitempty"`
	Aliases       []string `json:"aliases,omitempty"`
}

type shelfQuerySummaryEvidence struct {
	Source types.OperationSource `json:"source"`
}

type shelfQuerySummaryFact struct {
	Field          string                    `json:"field"`
	Value          any                       `json:"value"`
	Conditions     []types.ShelfCondition    `json:"conditions"`
	PartialOptions bool                      `json:"partial_options"`
	Origin         string                    `json:"origin"`
	OriginLabel    string                    `json:"origin_label"`
	EntityID       string                    `json:"entity_id,omitempty"`
	RelationID     string                    `json:"relation_id,omitempty"`
	RegionName     string                    `json:"region_name,omitempty"`
	Evidence       shelfQuerySummaryEvidence `json:"evidence"`
}

type shelfQuerySummaryItem struct {
	Entity             shelfQuerySummaryEntity  `json:"entity"`
	CurrentStage       string                   `json:"current_stage"`
	Recorded           bool                     `json:"recorded"`
	PartialOptions     bool                     `json:"partial_options"`
	MatchingConditions [][]types.ShelfCondition `json:"matching_conditions,omitempty"`
	Facts              []shelfQuerySummaryFact  `json:"facts"`
}

type shelfQuerySummaryResult struct {
	*types.ShelfQueryResult
	Items []shelfQuerySummaryItem `json:"items"`
}

func projectShelfQuerySummary(result *types.ShelfQueryResult) shelfQuerySummaryResult {
	summary := shelfQuerySummaryResult{
		ShelfQueryResult: result,
		Items:            make([]shelfQuerySummaryItem, 0, len(result.Items)),
	}
	for _, item := range result.Items {
		entity := item.Entity
		row := shelfQuerySummaryItem{
			Entity: shelfQuerySummaryEntity{
				ID: entity.ID, CanonicalName: entity.CanonicalName, Kind: entity.Kind,
				KindLabel: entity.KindLabel, Description: entity.Description, Code: entity.Code,
			},
			CurrentStage: item.CurrentStage, Recorded: item.Recorded, PartialOptions: item.PartialOptions,
			Facts: make([]shelfQuerySummaryFact, 0, len(item.Facts)),
		}
		if slices.ContainsFunc(entity.Aliases, func(alias string) bool { return alias != entity.CanonicalName }) {
			row.Entity.Aliases = entity.Aliases
		}
		if slices.ContainsFunc(item.MatchingConditions, func(group []types.ShelfCondition) bool { return len(group) > 0 }) {
			row.MatchingConditions = item.MatchingConditions
		}
		for _, fact := range item.Facts {
			entityID := fact.EntityID
			if entityID == entity.ID {
				entityID = ""
			}
			row.Facts = append(row.Facts, shelfQuerySummaryFact{
				Field: fact.Field, Value: fact.Value, Conditions: fact.Conditions, PartialOptions: fact.PartialOptions,
				Origin: fact.Origin, OriginLabel: fact.OriginLabel, EntityID: entityID, RelationID: fact.RelationID, RegionName: fact.RegionName,
				Evidence: shelfQuerySummaryEvidence{Source: fact.Evidence.Source},
			})
		}
		summary.Items = append(summary.Items, row)
	}
	return summary
}

func projectShelfGuideQuery(guide *service.ShelfGuide) map[string]any {
	type productLine struct {
		ID            string `json:"id"`
		CanonicalName string `json:"canonical_name"`
	}
	values := guide.Values
	lines := make([]productLine, 0, len(values.ProductLines))
	for _, line := range values.ProductLines {
		lines = append(lines, productLine{ID: line.ID, CanonicalName: line.CanonicalName})
	}
	return map[string]any{
		"library_id": guide.LibraryID, "library_updated_at": guide.LibraryUpdatedAt, "as_of": guide.AsOf,
		"values": map[string]any{
			"kinds": values.Kinds, "fields": values.Fields, "product_lines": lines, "regions": values.Regions,
			"markets": values.Markets, "stages": values.Stages, "module_types": values.ModuleTypes,
			"standards": values.Standards, "sale_statuses": values.SaleStatuses,
		},
	}
}

func registerShelfTools(server *mcp.Server, entities *service.EntityService, libraries interfaces.LibraryService) {
	if entities == nil {
		return
	}
	rules, err := skills.Files.ReadFile("reliquary/reference/shelf-supplement.md")
	if err != nil {
		panic(err)
	}
	addTool(server, "shelf_guide", mcp.ToolAnnotations{ReadOnlyHint: true}, "只查询、筛选时传 scope=query，读取字段键、产品线 ID 及其他筛选用值。补充或维护货架前读全量（省略 scope 或传 scope=full），返回 rules、实时可用值 values、max_file_bytes 和已保存 import_plans。不传 node_id 时另含与方案校验同源的 import_fields；传 node_id 附节点缺口。"+shelfExpertNotice+externalContentNotice,
		object(map[string]any{
			"library_id": text("已开启货架的库 ID，必填"),
			"node_id":    text("可选产品线、平台、产品名称、型号或部件 ID，省略或空时读取库级规范"),
			"scope":      enum("省略或 full 返回全量指南；query 只返回查询用值，不能与 node_id 同用", "full", "query"),
		}, "library_id"), func(ctx context.Context, in struct {
			LibraryID string  `json:"library_id"`
			NodeID    *string `json:"node_id,omitempty"`
			Scope     string  `json:"scope,omitempty"`
		}) (any, error) {
			var nodeID string
			if in.NodeID != nil {
				nodeID = strings.TrimSpace(*in.NodeID)
			}
			if in.Scope == "query" && nodeID != "" {
				return nil, apperrors.NewBadRequestError("scope=query cannot be combined with node_id")
			}
			guide, err := entities.ShelfGuide(ctx, in.LibraryID, nodeID)
			if err != nil {
				return nil, err
			}
			if in.Scope == "query" {
				return projectShelfGuideQuery(guide), nil
			}
			return struct {
				*service.ShelfGuide
				Rules string `json:"rules"`
			}{guide, string(rules)}, nil
		})
	addTool(server, "shelf_find", mcp.ToolAnnotations{ReadOnlyHint: true}, "按名称、别名或代码找货架节点，查询文本放在 q。返回 items（含 id、kind、kind_label）、分页前 total 和 truncated，不自动选择同名候选。truncated=true 表示本次未覆盖全部结果，非首页也为 true；offset 加本页条数小于 total 时才有下一页。"+shelfExpertNotice+externalContentNotice,
		object(map[string]any{
			"library_id": text("已开启货架的库 ID，必填"), "q": text("名称、别名或代码中的字面文本，必填"),
			"limit": integer("默认 50，最大 100", 1, 100), "offset": integer("跳过条数，默认 0", 0, 0),
		}, "library_id", "q"), func(ctx context.Context, in shelfFindInput) (any, error) {
			return entities.ShelfFind(ctx, in.LibraryID, in.ShelfFindRequest)
		})
	addTool(server, "shelf_get", mcp.ToolAnnotations{ReadOnlyHint: true}, "按已澄清的节点 ID 读取详情，支持部件组合与业务时间。返回 entity、shelf、facts、as_of、recorded，事实保留条件、来源日志、快照及生效和记录时间；recorded=false 表示该时点无记录。"+shelfExpertNotice+externalContentNotice,
		object(map[string]any{
			"library_id": text("已开启货架的库 ID，必填"), "node_id": text("候选中明确选定的节点 ID，必填"),
			"combination": map[string]any{"type": "object", "additionalProperties": text("该部件类型选择的部件 ID，空值视为未选择"), "description": "部件类型键到部件 ID 的映射，指定时须选择每个选配部件类型；没有选择时返回所有适用条件"},
			"as_of":       text("业务时间，RFC3339，省略或空为当前时间"),
		}, "library_id", "node_id"), func(ctx context.Context, in shelfGetInput) (any, error) {
			options, err := in.readOptions()
			if err != nil {
				return nil, err
			}
			return entities.ShelfGet(ctx, in.LibraryID, in.NodeID, options)
		})
	registerShelfQueryTool(server, entities.ShelfQuery)
	mcp.AddTool(server, &mcp.Tool{Name: "shelf_submit", Annotations: &mcp.ToolAnnotations{DestructiveHint: new(true), OpenWorldHint: new(false)}, Description: "提交有类型的货架操作列表，返回持久化变更集及逐项 before、after、conflicts。未带 confirmed 或为 false 只保存待确认提议，不改货架。预览后用 changeset_id、revision 和逐项 decisions 继续保存或确认同一变更集，不重传 source、operations。必须向用户展示差异与冲突并取得明确同意后才传 confirmed=true，不得自行补确认。含义不确定项必须先修正、放弃或暂缓，普通 apply 不能跳过。" + shelfExpertNotice + externalContentNotice, InputSchema: object(map[string]any{
		"library_id":   text("已开启货架的库 ID，必填"),
		"changeset_id": text("继续处理先前返回的待确认变更集 ID；此时必传 revision，不传 source、operations"), "revision": integer("读取到的变更集修订号", 1, 0),
		"source":     object(map[string]any{"type": enum("来源类型", "agent"), "agent_name": text("提交 agent 名称，必填")}, "type", "agent_name"),
		"operations": boundedArray("有类型操作列表，按顺序执行；用 $操作id 引用本批前项，名称原样保存", shelfOperationSchema(), 1, 500),
		"confirmed":  boolean("仅在用户明确同意所展示的差异后传 true；省略或 false 只保存提议"),
		"decisions":  map[string]any{"type": "array", "items": shelfDecisionSchema()},
	}, "library_id")}, func(ctx context.Context, request *mcp.CallToolRequest, _ shelfSubmitInput) (*mcp.CallToolResult, any, error) {
		// Configurable payloads keep open schemas, but their typed envelopes must
		// reject unknown fields just like the HTTP changeset endpoint.
		var in shelfSubmitInput
		decoder := json.NewDecoder(bytes.NewReader(request.Params.Arguments))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&in); err != nil {
			return nil, nil, apperrors.NewBadRequestError(err.Error())
		}
		output, err := submitShelf(ctx, entities, libraries, in, request.Params.Arguments)
		if err != nil {
			if maintenanceops.IsPausedError(err) {
				return nil, nil, err
			}
			var app *apperrors.AppError
			if !errors.As(err, &app) {
				return nil, nil, err
			}
			failure, encodeErr := contractOutput(map[string]any{"error": app})
			if encodeErr != nil {
				return nil, nil, encodeErr
			}
			data, encodeErr := json.Marshal(failure)
			if encodeErr != nil {
				return nil, nil, encodeErr
			}
			return &mcp.CallToolResult{IsError: true, StructuredContent: failure, Content: []mcp.Content{&mcp.TextContent{Text: string(data)}}}, nil, nil
		}
		value, err := contractOutput(output)
		return nil, value, err
	})
}

func submitShelf(ctx context.Context, entities *service.EntityService, libraries interfaces.LibraryService, in shelfSubmitInput, arguments json.RawMessage) (*types.ShelfChangeset, error) {
	switch {
	case in.ChangesetID != "":
		if in.Revision < 1 || in.Operations != nil || in.Source != nil {
			return nil, apperrors.NewBadRequestError("review requires revision and must not replace source or operations; use decisions instead")
		}
	case in.Revision != 0:
		return nil, apperrors.NewBadRequestError("revision requires changeset_id")
	case in.Source == nil || in.Source.Type != "agent":
		return nil, apperrors.NewBadRequestError("shelf_submit requires a named agent source")
	}
	if err := preserveShelfParserSettings(ctx, libraries, in, arguments); err != nil {
		return nil, err
	}
	if in.ChangesetID != "" {
		return entities.ReviewShelfChangeset(ctx, in.LibraryID, in.ChangesetID, types.ShelfChangesetReview{Revision: in.Revision, Decisions: in.Decisions}, in.Confirmed)
	}
	return entities.SubmitShelfChangeset(ctx, in.LibraryID, types.ShelfChangesetInput{Source: *in.Source, Operations: in.Operations, Confirmed: in.Confirmed, Decisions: in.Decisions})
}

type shelfOperationPresence struct {
	Library *struct {
		ShelfConfig *struct {
			Parsers       json.RawMessage `json:"parsers"`
			DefaultParser json.RawMessage `json:"default_parser"`
			ParserRules   json.RawMessage `json:"parser_rules"`
			MaxFileBytes  json.RawMessage `json:"max_file_bytes"`
		} `json:"shelf_config"`
	} `json:"library"`
}

func preserveShelfParserSettings(ctx context.Context, libraries interfaces.LibraryService, in shelfSubmitInput, arguments json.RawMessage) error {
	if len(in.Operations) == 0 && len(in.Decisions) == 0 {
		return nil
	}
	// The typed ShelfConfig cannot distinguish a missing key from an explicit
	// zero value. Inspect the original arguments, before omitempty can erase it.
	var fields struct {
		Operations []shelfOperationPresence `json:"operations"`
		Decisions  []struct {
			Replacement shelfOperationPresence `json:"replacement"`
		} `json:"decisions"`
	}
	if err := json.Unmarshal(arguments, &fields); err != nil {
		return apperrors.NewBadRequestError(err.Error())
	}

	var current *types.Library
	preserve := func(op *types.ShelfOperation, fields shelfOperationPresence) error {
		if op == nil || op.Type != "configure_shelf" || op.Library == nil || op.Library.ShelfConfig == nil {
			return nil
		}
		raw := fields.Library.ShelfConfig
		keepParsers := raw.Parsers == nil && raw.DefaultParser == nil && raw.ParserRules == nil
		keepFileLimit := raw.MaxFileBytes == nil
		if !keepParsers && !keepFileLimit {
			return nil
		}
		if current == nil {
			if libraries == nil {
				return apperrors.NewInternalServerError("library settings service is unavailable")
			}
			library, err := libraries.GetLibraryByID(ctx, in.LibraryID)
			if err != nil {
				return err
			}
			current = library
		}
		// Keep the caller's revision. The changeset service checks it again
		// under the library lock before applying this configuration.
		config := op.Library.ShelfConfig
		if keepParsers {
			config.Parsers = current.ShelfConfig.Parsers
			config.DefaultParser = current.ShelfConfig.DefaultParser
			config.ParserRules = current.ShelfConfig.ParserRules
		}
		if keepFileLimit {
			config.MaxFileBytes = current.ShelfConfig.MaxFileBytes
		}
		return nil
	}
	for index := range in.Operations {
		if err := preserve(&in.Operations[index], fields.Operations[index]); err != nil {
			return err
		}
	}
	for index, decision := range in.Decisions {
		if err := preserve(decision.Replacement, fields.Decisions[index].Replacement); err != nil {
			return err
		}
	}
	return nil
}

func shelfOperationSchema() map[string]any {
	// Payload fields follow the shared changeset DTO. Business validation and
	// uncertain meanings remain owned by the changeset service.
	return object(map[string]any{
		"id":        text("本批唯一操作 ID，省略由服务端分配"),
		"type":      enum("操作类型，提供对应数据字段", "create_entity", "update_entity", "add_alias", "archive_entity", "missing_entity", "save_relation", "end_relation", "set_entity_link", "configure_shelf", "set_sale_statuses", "set_parameter_values", "create_certification", "update_certification", "add_document_version", "classify_document", "select_document_version", "reparse_document", "save_import_plan", "import_notice"),
		"entity_id": text("目标实体 ID，可用 $操作id 引用前项"), "candidate_entity_id": text("疑似同一的实体 ID，须由提交方决定"),
		"entity": object(map[string]any{
			"name": text("原始名称"), "kind": text("本库类别键"), "code": text("代码"), "description": text("说明"), "aliases": stringArray("明确别名"),
			"attributes": shelfPayloadSchema("完整属性快照"), "auto_match": map[string]any{"type": "object", "additionalProperties": boolean("是否匹配此名称")},
			"effective_at": text("RFC3339 生效时间"), "name_confirmations": shelfNameConfirmationsSchema(),
		}, "name", "kind"),
		"patch": object(map[string]any{
			"revision": integer("读取到的实体修订号，必填", 1, 0), "name": text("原始名称"), "kind": text("类别键"), "code": text("代码"), "description": text("说明"),
			"aliases": stringArray("完整别名列表"), "attributes": shelfPayloadSchema("完整属性快照"),
			"auto_match": map[string]any{"type": "object", "additionalProperties": boolean("是否匹配此名称")}, "archived": boolean("归档状态"),
			"effective_at": text("RFC3339 生效时间"), "name_confirmations": shelfNameConfirmationsSchema(),
		}, "revision"),
		"revision": integer("读取到的实体修订号或关系版本", 1, 0), "alias": text("明确新增的别名"), "effective_at": text("状态、参数或认证的 RFC3339 生效时间"),
		"relation_id": text("修改或结束的关系 ID"), "valid_to": text("结束关系的 RFC3339 时间"),
		"relation": object(map[string]any{
			"subject_id": text("主体 ID"), "object_id": text("客体 ID"), "relation_type": text("本库关系类型键"), "attributes": shelfPayloadSchema("完整关系属性"),
			"version": integer("修改时的关系版本", 1, 0), "valid_from": text("RFC3339 生效时间"),
		}, "subject_id", "object_id", "relation_type"),
		"entry_id": text("明确关联的资料 ID"), "excluded": boolean("是否排除此关联"), "relation_type": text("资料关联类型"),
		"library": shelfPayloadSchema("configure_shelf 的库设置 patch。先用 get_library 读取货架配置，提交 shelf_config 时完整带上区域、市场、阶段等业务字段，原样保留无需改动的值。省略 parsers、default_parser、parser_rules 会保留整组解析器设置，提供任一键则整组按提交值处理。省略 max_file_bytes 会保留当前文件大小上限。"), "library_updated_at": text("从 shelf_guide 读取到的库更新时间，RFC3339"),
		"sale_statuses": map[string]any{"type": "array", "items": object(map[string]any{
			"region": text("配置区域键"), "status": enum("状态，空白须提交方决定", "GA", "DEV", "Planning", "EOM", "待定", ""),
			"planned_eom": boolean("计划退市"), "notes": text("备注"), "raw": text("原始写法"), "conditions": shelfConditionsSchema(),
		}, "region", "status")},
		"parameter_values": map[string]any{"type": "object", "description": "字段键到参数值数组，空数组移除该参数", "additionalProperties": map[string]any{"type": "array", "items": object(map[string]any{
			"value": map[string]any{"description": "按配置字段类型提供值，数值也可为闭区间 {min,max}"}, "conditions": shelfConditionsSchema(),
		}, "value")}},
		"certification":   shelfPayloadSchema("认证完整字段：name、owner_id、standard、certification_object、cell_part_id、region、year、agency、progress、notes（备注，最多 20000 字）、start_date、planned_date（计划取证日期）、obtained_date（实际取证日期，不得晚于今天，未取证留空）、issued_date、validity、number、cloud_url、conditions；新增须给 name，region 为配置区域键或空（不分地区），日期为 YYYY-MM-DD；不猜所属节点"),
		"document":        shelfPayloadSchema("资料版本：name、owner_id 或 unassigned=true、requirement_ids（多项资料要求 ID，兼容旧 requirement_id）、certificate_number、attachment_id 或 cloud_url、entry_id、version_label、stage(draft/final)、file_category、origin、occurred_at、conditions；归属须明确指定"),
		"classification":  shelfPayloadSchema("classify_document 的完整归类：owner_id、requirement_ids、certificate_number、conditions；作用于同一文件全部版本"),
		"version_id":      text("select_document_version 选择的本文件已有版本 ID"),
		"reparse":         object(map[string]any{"version_id": text("原资料版本 ID"), "parser_key": text("配置解析器键")}, "version_id", "parser_key"),
		"import_plan":     shelfPayloadSchema("保存导入方案，字段与 HTTP 变更集 save_import_plan 相同，含 key、revision、file_kind、name、sheets 等映射"),
		"import_location": shelfPayloadSchema("导入来源位置，与 HTTP 变更集相同"),
		"issues": map[string]any{"type": "array", "items": object(map[string]any{
			"type": enum("提交方标出的问题或反馈；unmapped_column 仅用于 import_notice", "unparseable", "uncertain", "required_missing", "cross_table_contradiction", "unmapped_column"), "message": text("原始问题说明"), "details": map[string]any{},
		}, "type")},
	}, "type")
}

func shelfDecisionSchema() map[string]any {
	return object(map[string]any{
		"item_id": text("变更集项 ID"), "action": enum("逐项决定", "apply", "discard", "defer", "replace", "same_entity", "keep", "retire", "return_to_submitter"),
		"target_entity_id": text("明确选择的目标实体 ID"), "target_revision": integer("目标修订号", 1, 0),
		"name_confirmations": shelfNameConfirmationsSchema(), "replacement": shelfOperationSchema(),
	}, "item_id", "action")
}

func shelfNameConfirmationsSchema() map[string]any {
	return map[string]any{"type": "array", "items": object(map[string]any{
		"other_entity_id": text("确认同名的另一实体 ID"), "other_kind": text("另一实体类别键"), "name": text("确认的原始同名写法"),
	}, "other_entity_id", "other_kind", "name")}
}

func shelfPayloadSchema(description string) map[string]any {
	return map[string]any{"type": "object", "description": description, "additionalProperties": true}
}

func shelfConditionsSchema() map[string]any {
	return map[string]any{"type": "array", "description": "各部件类型条件取交集，同一部件类型的部件集合内任选其一，空数组为全部适用", "items": object(map[string]any{
		"module_type": text("本库部件类型键"), "part_ids": map[string]any{"type": "array", "minItems": 1, "items": text("允许的本库部件 ID")},
	}, "module_type", "part_ids")}
}
