package mcpserver

import (
	"context"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"reliquary/internal/application/service"
	"reliquary/internal/types"
	"reliquary/internal/types/interfaces"
)

type libraryOverview struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Directory    string `json:"directory"`
	Description  string `json:"description"`
	EntryCount   int64  `json:"entry_count"`
	ShelfEnabled bool   `json:"shelf_enabled"`
}

type librarySummary struct {
	libraryOverview
	ContentTypes []string `json:"content_types"`
}

type libraryDetail struct {
	libraryOverview
	ContentTypes          []types.LibraryContentType  `json:"content_types"`
	CollectContent        string                      `json:"collect_content"`
	ExcludeContent        string                      `json:"exclude_content"`
	DeduplicationRule     string                      `json:"deduplication_rule"`
	SourceEvidenceRule    string                      `json:"source_evidence_rule"`
	ReviewCriteria        string                      `json:"review_criteria"`
	RelationTypes         []types.LibraryRelationType `json:"relation_types"`
	DocumentRelationTypes []string                    `json:"document_relation_types"`
	EntityMode            string                      `json:"entity_mode"`
	EntitySchema          types.EntitySchema          `json:"entity_schema"`
	ShelfConfig           libraryShelfConfig          `json:"shelf_config"`
	ProductLibraryIDs     []string                    `json:"product_library_ids"`
	FeedEnabled           bool                        `json:"feed_enabled"`
}

type libraryShelfConfig struct {
	Regions                  []types.ShelfOption   `json:"regions,omitempty"`
	Markets                  []types.ShelfOption   `json:"markets,omitempty"`
	Stages                   []types.ShelfOption   `json:"stages,omitempty"`
	ModuleTypes              []types.ShelfOption   `json:"module_types,omitempty"`
	Standards                []types.ShelfStandard `json:"standards,omitempty"`
	ChecklistMarketsByRegion map[string]string     `json:"checklist_markets_by_region,omitempty"`
}

func registerLibraryTools(server *mcp.Server, catalog interfaces.LibraryService) {
	if catalog == nil {
		return
	}
	addTool(server, "list_libraries", mcp.ToolAnnotations{ReadOnlyHint: true}, "列出全部库的 ID、名称、英文目录、说明、资料数、货架是否开启和内容类型名称，用于选择资料库。用 get_library 读取所选库的配置。"+externalContentNotice, map[string]any{"type": "object", "properties": map[string]any{}}, func(ctx context.Context, _ struct{}) (any, error) {
		libraries, err := catalog.ListLibraries(ctx)
		if err != nil {
			return nil, err
		}
		summaries := make([]librarySummary, 0, len(libraries))
		for _, library := range libraries {
			names := make([]string, 0, len(library.ContentTypes))
			for _, contentType := range library.ContentTypes {
				names = append(names, contentType.Name)
			}
			summaries = append(summaries, librarySummary{overviewOf(library), names})
		}
		return map[string]any{"libraries": summaries}, nil
	})
	addTool(server, "get_library", mcp.ToolAnnotations{ReadOnlyHint: true}, "读取一个库的收录说明、去重规则、内容与关系类型、实体字段、货架设置和关注动态配置。旧审核标准与来源依据规则仅供读取，不决定新资料准入。"+externalContentNotice,
		object(map[string]any{"library": text("必填，库 ID 或英文目录名；可调用 list_libraries 选库")}, "library"),
		func(ctx context.Context, in struct {
			Library string `json:"library"`
		}) (any, error) {
			library, err := service.ResolveLibrarySelector(ctx, catalog, in.Library)
			if err != nil {
				return nil, err
			}
			rules, _ := types.RulesForTemplate(library.Template)
			shelf := library.ShelfConfig
			return libraryDetail{
				libraryOverview: overviewOf(library),
				ContentTypes:    library.ContentTypes, CollectContent: library.Description, ExcludeContent: library.ReviewCriteria,
				DeduplicationRule: rules.Deduplication, SourceEvidenceRule: library.SourceEvidenceRule, ReviewCriteria: library.ReviewCriteria,
				RelationTypes: library.RelationTypes, DocumentRelationTypes: library.DocumentRelationTypes,
				EntityMode: library.EntityMode, EntitySchema: library.EntitySchema,
				ShelfConfig: libraryShelfConfig{
					Regions: shelf.Regions, Markets: shelf.Markets, Stages: shelf.Stages,
					ModuleTypes: shelf.ModuleTypes, Standards: shelf.Standards, ChecklistMarketsByRegion: shelf.ChecklistMarketsByRegion,
				},
				ProductLibraryIDs: library.ProductLibraryIDs, FeedEnabled: library.FeedEnabled,
			}, nil
		})
}

func overviewOf(library *types.Library) libraryOverview {
	return libraryOverview{ID: library.ID, Name: library.Name, Directory: library.Directory, Description: library.Description,
		EntryCount: library.EntryCount, ShelfEnabled: library.ShelfEnabled}
}

// A shelf changeset can include parser settings in its operation and snapshots.
// Omit the URL entirely because credentials can also be passed in its query.
func omitShelfParserCredentials(value any) {
	config, _ := value.(map[string]any)
	parsers, _ := config["parsers"].([]any)
	for _, item := range parsers {
		parser, _ := item.(map[string]any)
		delete(parser, "authorization")
		delete(parser, "url")
	}
}
