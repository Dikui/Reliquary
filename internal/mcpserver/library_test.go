package mcpserver

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"unicode/utf8"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/stretchr/testify/require"
	"reliquary/internal/types"
	"reliquary/internal/types/interfaces"
)

// catalogFixture replaces the space-scoped database catalog.
type catalogFixture struct {
	interfaces.LibraryService
	libraries []*types.Library
}

func (f catalogFixture) ListLibraries(context.Context) ([]*types.Library, error) {
	return f.libraries, nil
}

func connectLibraryTools(t *testing.T, libraries ...*types.Library) *mcp.ClientSession {
	t.Helper()
	implementation := &mcp.Implementation{Name: "library test", Version: "1"}
	server := mcp.NewServer(implementation, nil)
	registerLibraryTools(server, catalogFixture{libraries: libraries})
	return connectInMemoryMCP(t, server)
}

func connectInMemoryMCP(t *testing.T, server *mcp.Server) *mcp.ClientSession {
	t.Helper()
	clientTransport, serverTransport := mcp.NewInMemoryTransports()
	serverSession, err := server.Connect(t.Context(), serverTransport, nil)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, serverSession.Close()) })
	client, err := mcp.NewClient(&mcp.Implementation{Name: "test client", Version: "1"}, nil).Connect(t.Context(), clientTransport, nil)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, client.Close()) })
	return client
}

func readLibraryTool(t *testing.T, client *mcp.ClientSession, name string, args map[string]any) (string, map[string]any) {
	t.Helper()
	result, err := client.CallTool(t.Context(), &mcp.CallToolParams{Name: name, Arguments: args})
	require.NoError(t, err)
	require.False(t, result.IsError, "%v", result.Content)
	raw, err := json.Marshal(result.StructuredContent)
	require.NoError(t, err)
	require.Len(t, result.Content, 1)
	body := result.Content[0].(*mcp.TextContent).Text
	require.JSONEq(t, string(raw), body)
	var data map[string]any
	require.NoError(t, json.Unmarshal(raw, &data))
	return body, data
}

// Small spec, ADR 0032: the catalog wire contract fits the evaluation sizes.
func TestListLibrariesReturnsOnlySelectionFields(t *testing.T) {
	for _, size := range []struct{ count, maxChars int }{{1, 1000}, {35, 10000}} {
		t.Run(fmt.Sprint(size.count), func(t *testing.T) {
			libraries := make([]*types.Library, size.count)
			for i := range libraries {
				libraries[i] = &types.Library{
					ID: fmt.Sprintf("00000000-0000-0000-0000-%012d", i), Directory: fmt.Sprintf("customer-product-materials-%02d", i),
					Name: fmt.Sprintf("产品货架和技术资料 %02d", i), EntryCount: 123, ShelfEnabled: true,
					ContentTypes: []types.LibraryContentType{{Name: "规格书"}, {Name: "认证"}, {Name: "测试报告"}},
				}
			}
			client := connectLibraryTools(t, libraries...)
			body, data := readLibraryTool(t, client, "list_libraries", map[string]any{})
			chars := utf8.RuneCountInString(body)
			t.Logf("%d libraries: %d characters", size.count, chars)
			require.LessOrEqual(t, chars, size.maxChars)
			require.Len(t, data, 1)
			rows := data["libraries"].([]any)
			require.Len(t, rows, size.count)
			for i, library := range libraries {
				require.Equal(t, map[string]any{
					"id": library.ID, "name": library.Name, "directory": library.Directory, "description": "",
					"entry_count": float64(123), "shelf_enabled": true, "content_types": []any{"规格书", "认证", "测试报告"},
				}, rows[i])
			}
		})
	}
}

// Small spec, ADR 0032: IDs and directories select the same business configuration.
func TestGetLibraryResolvesIDAndDirectory(t *testing.T) {
	library := &types.Library{
		ID: "shelf-id", Directory: "product-shelf", Name: "产品货架", Description: "收录规格书",
		Template: types.TemplateStandard, ReviewCriteria: "旧审核标准", SourceEvidenceRule: "旧来源规则",
		ShelfEnabled: true, FeedEnabled: true, EntityMode: types.EntityModeManaged,
		EntitySchema: types.ProductShelfSchema(), RelationTypes: types.ProductShelfRelations(),
		ContentTypes: []types.LibraryContentType{{Name: "规格书", Enabled: true}}, DocumentRelationTypes: []string{"specification"},
		ProductLibraryIDs: []string{"related-products"},
		ShelfConfig: types.ShelfConfig{
			Regions: []types.ShelfOption{{Key: "eu", Name: "欧洲"}}, Markets: []types.ShelfOption{{Key: "eu", Name: "欧洲市场"}},
			Stages: []types.ShelfOption{{Key: "design", Name: "设计"}}, ModuleTypes: []types.ShelfOption{{Key: "cell", Name: "电芯"}},
			Standards: []types.ShelfStandard{{Key: "standard", Name: "测试标准"}}, ChecklistMarketsByRegion: map[string]string{"eu": "eu"},
		},
	}
	client := connectLibraryTools(t, library)
	_, byID := readLibraryTool(t, client, "get_library", map[string]any{"library": library.ID})
	_, byDirectory := readLibraryTool(t, client, "get_library", map[string]any{"library": " " + library.Directory + " "})
	require.Equal(t, byID, byDirectory)
	var keys []string
	for key := range byID {
		keys = append(keys, key)
	}
	require.ElementsMatch(t, []string{
		"id", "name", "directory", "description", "entry_count", "shelf_enabled", "content_types",
		"collect_content", "exclude_content", "deduplication_rule", "source_evidence_rule", "review_criteria",
		"relation_types", "document_relation_types", "entity_mode", "entity_schema", "shelf_config", "product_library_ids", "feed_enabled",
	}, keys)
	require.Equal(t, library.ID, byID["id"])
	require.Equal(t, library.Description, byID["collect_content"])
	require.Equal(t, library.ReviewCriteria, byID["review_criteria"])
	require.Equal(t, library.ReviewCriteria, byID["exclude_content"])
	require.Equal(t, library.SourceEvidenceRule, byID["source_evidence_rule"])
	require.NotEmpty(t, byID["deduplication_rule"])
	require.NotEmpty(t, byID["entity_schema"].(map[string]any)["fields"])
	require.NotEmpty(t, byID["entity_schema"].(map[string]any)["kinds"])
	config := byID["shelf_config"].(map[string]any)
	for _, key := range []string{"regions", "markets", "stages", "module_types", "standards", "checklist_markets_by_region"} {
		require.NotEmpty(t, config[key], key)
	}
}

// Small spec, ADR 0032: unknown selectors return the ingest lookup error.
func TestGetLibraryReportsMissingLibrary(t *testing.T) {
	client := connectLibraryTools(t, &types.Library{ID: "existing", Directory: "known"})
	result, err := client.CallTool(t.Context(), &mcp.CallToolParams{
		Name: "get_library", Arguments: map[string]any{"library": "missing"},
	})
	require.NoError(t, err)
	require.True(t, result.IsError)
	require.Contains(t, result.Content[0].(*mcp.TextContent).Text, "library is missing or does not exist; call list_libraries")
}

// Small regression, ADR 0032: neither wire representation includes parser credentials.
func TestLibraryToolsOmitShelfParserCredentials(t *testing.T) {
	library := &types.Library{
		ID: "shelf-id", Directory: "product-shelf", ShelfEnabled: true,
		ShelfConfig: types.ShelfConfig{Parsers: []types.ShelfParser{{
			Key: "external", Type: "http", Authorization: "synthetic-parser-secret",
			URL: "https://example.org/parse?token=synthetic-url-secret",
		}}},
	}
	client := connectLibraryTools(t, library)
	for tool, args := range map[string]map[string]any{"list_libraries": {}, "get_library": {"library": library.ID}} {
		body, _ := readLibraryTool(t, client, tool, args)
		require.NotContains(t, body, "authorization")
		require.NotContains(t, body, "synthetic-parser-secret")
		require.NotContains(t, body, "synthetic-url-secret")
	}
}
