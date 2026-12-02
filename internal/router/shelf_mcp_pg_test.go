package router

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/stretchr/testify/require"
	"reliquary/internal/types"
	"reliquary/skills"
)

// Medium spec, task 21 / ADR 0023: MCP find preserves candidate identities,
// category labels and the full count when its response is paginated.
func TestShelfMCPFindReturnsCandidatesAndTotal(t *testing.T) {
	f, library, nodes := shelfModelSetup(t)
	client := f.connect(t, "2025-11-25")
	var result types.ShelfFindResult
	mcpCall(t, client, "shelf_find", map[string]any{"library_id": library.ID, "q": "Synthetic", "limit": 1}, &result)
	require.EqualValues(t, 8, result.Total)
	require.True(t, result.Truncated)
	require.Len(t, result.Items, 1)
	require.Equal(t, shelfNode(nodes, "a"), result.Items[0].ID)
	require.Equal(t, "part", result.Items[0].Kind)
	require.NotEmpty(t, result.Items[0].KindLabel)
	var expected types.ShelfFindResult
	f.request(http.MethodGet, "/libraries/"+library.ID+"/shelf/find?q=Synthetic&limit=1", nil, http.StatusOK, &expected)
	require.Equal(t, expected, result)
}

// Medium spec, task 21: tool discovery and the embedded guide deliver the
// shelf expert's answer rules before an external agent starts its work.
func TestShelfMCPExpertInstructionsAreDiscoverable(t *testing.T) {
	f := newMCPFixture(t)
	client := f.connect(t, "2025-11-25")
	listed, err := client.ListTools(context.Background(), nil)
	require.NoError(t, err)
	for _, tool := range listed.Tools {
		if !strings.HasPrefix(tool.Name, "shelf_") {
			continue
		}
		for _, rule := range []string{"来源", "时点", "适用条件", "来自部件", "来自上层", "GA", "可销售", "认证齐全", "总数", "截断", "同名且影响答案时先澄清", "货架中没有记录", "shelf-expert"} {
			require.Contains(t, tool.Description, rule, tool.Name)
		}
	}
	guide, err := client.CallTool(context.Background(), &mcp.CallToolParams{Name: "reliquary_guide", Arguments: map[string]any{"workflow": "shelf-expert"}})
	require.NoError(t, err)
	require.False(t, guide.IsError)
	content := guide.Content[0].(*mcp.TextContent).Text
	for _, rule := range []string{"shelf_find", "shelf_get", "shelf_query", "shelf_guide", "shelf_submit", "来源", "时点", "适用条件", "来自部件", "来自上层", "GA", "可销售", "认证齐全", "总数", "截断", "同名", "货架中没有记录", "confirmed=true", "含义不确定"} {
		require.Contains(t, content, rule)
	}
	rules, err := skills.Files.ReadFile("reliquary/rules.md")
	require.NoError(t, err)
	require.Contains(t, string(rules), "货架专家")
	require.Contains(t, string(rules), "shelf_submit")
}

// Medium spec, task 21 / ADR 0023: a submit without confirmation persists its
// diff for the web reviewer, and leaves the proposed entity absent.
func TestShelfMCPSubmitWithoutConfirmationPersistsOnlyProposal(t *testing.T) {
	f, library := newProductShelfFixture(t)
	client := f.connect(t, "2025-11-25")
	for _, confirmed := range []any{nil, false} {
		input := map[string]any{"library_id": library.ID, "source": map[string]any{"type": "agent", "agent_name": "Synthetic assistant"}, "operations": []any{
			map[string]any{"id": "line", "type": "create_entity", "entity": map[string]any{"name": " Synthetic MCP line ", "kind": "product_line"}},
		}}
		if confirmed != nil {
			input["confirmed"] = confirmed
		}
		var draft types.ShelfChangeset
		mcpCall(t, client, "shelf_submit", input, &draft)
		require.Equal(t, "pending", draft.Status)
		require.NotEmpty(t, draft.ID)
		require.Len(t, draft.Items, 1)
		require.Equal(t, "new", draft.Items[0].Conflicts[0].Type)
		require.JSONEq(t, "null", string(draft.Items[0].Before))
		require.Contains(t, string(draft.Items[0].After), " Synthetic MCP line ")
		var saved types.ShelfChangeset
		f.request(http.MethodGet, "/libraries/"+library.ID+"/shelf/changesets/"+draft.ID, nil, http.StatusOK, &saved)
		require.Equal(t, draft.ID, saved.ID)
		require.Equal(t, draft.Status, saved.Status)
		require.Equal(t, draft.Revision, saved.Revision)
		require.Equal(t, draft.Source, saved.Source)
		expectedItems, err := json.Marshal(draft.Items)
		require.NoError(t, err)
		savedItems, err := json.Marshal(saved.Items)
		require.NoError(t, err)
		require.JSONEq(t, string(expectedItems), string(savedItems))
		var found types.ShelfFindResult
		mcpCall(t, client, "shelf_find", map[string]any{"library_id": library.ID, "q": "Synthetic MCP line"}, &found)
		require.Zero(t, found.Total)
	}
}

const (
	shelfMCPParserSecret = "synthetic-parser-secret"
	shelfMCPParserURL    = "https://example.org/parse?token=synthetic-url-secret"
)

func shelfMCPParserFixture(t *testing.T) (*managedNamesFixture, types.Library, *mcp.ClientSession) {
	t.Helper()
	f, library := newProductShelfFixture(t)
	shelfParserSettings(f, &library, map[string]any{
		"default_parser": "external",
		"parsers": []types.ShelfParser{{
			Key: "external", Name: "External parser", Type: "http", URL: shelfMCPParserURL,
			Authorization: shelfMCPParserSecret, TimeoutSeconds: 30, Concurrency: 1,
		}},
		"parser_rules":   []types.ShelfParserRule{{ParserKey: "external", Extension: ".pdf"}},
		"max_file_bytes": 8 << 20,
		"regions":        []types.ShelfOption{{Key: "eu", Name: "Europe"}},
	})
	f.request(http.MethodGet, "/libraries/"+library.ID, nil, http.StatusOK, &library)
	require.Len(t, library.ShelfConfig.Parsers, 1)
	require.Equal(t, shelfMCPParserSecret, library.ShelfConfig.Parsers[0].Authorization)
	require.Equal(t, shelfMCPParserURL, library.ShelfConfig.Parsers[0].URL)
	return f, library, f.connect(t, "2025-11-25")
}

func shelfMCPConfigureOperation(library types.Library, patch map[string]any) map[string]any {
	return map[string]any{
		"id": "settings", "type": "configure_shelf", "library_updated_at": library.UpdatedAt, "library": patch,
	}
}

func shelfMCPSettingsSubmitArgs(library types.Library, operation map[string]any) map[string]any {
	return map[string]any{
		"library_id": library.ID, "source": map[string]string{"type": "agent", "agent_name": "Synthetic assistant"},
		"operations": []any{operation},
	}
}

func shelfMCPSettingsResult(t *testing.T, result *mcp.CallToolResult) []byte {
	t.Helper()
	raw, err := json.Marshal(result.StructuredContent)
	require.NoError(t, err)
	require.Len(t, result.Content, 1)
	body := result.Content[0].(*mcp.TextContent).Text
	require.JSONEq(t, string(raw), body)
	require.NotContains(t, body, shelfMCPParserSecret)
	require.NotContains(t, body, shelfMCPParserURL)
	require.NotContains(t, body, "synthetic-url-secret")
	require.NotRegexp(t, `"(authorization|url)"\s*:`, body)
	return raw
}

func shelfMCPSubmitSettings(t *testing.T, client *mcp.ClientSession, arguments map[string]any) types.ShelfChangeset {
	t.Helper()
	result, err := client.CallTool(t.Context(), &mcp.CallToolParams{Name: "shelf_submit", Arguments: arguments})
	require.NoError(t, err)
	require.False(t, result.IsError, "%+v", result)
	var changeset types.ShelfChangeset
	require.NoError(t, json.Unmarshal(shelfMCPSettingsResult(t, result), &changeset))
	return changeset
}

// Medium spec, ADR 0032: passing only the business configuration preserves the
// complete parser settings on confirmation and keeps credentials out of MCP.
func TestShelfMCPConfigurePreservesOmittedParserSettings(t *testing.T) {
	f, library, client := shelfMCPParserFixture(t)
	regions := []types.ShelfOption{{Key: "eu", Name: "Europe"}, {Key: "jp", Name: "Japan"}}
	operation := shelfMCPConfigureOperation(library, map[string]any{"shelf_config": map[string]any{"regions": regions}})
	draft := shelfMCPSubmitSettings(t, client, shelfMCPSettingsSubmitArgs(library, operation))
	require.Equal(t, "pending", draft.Status)

	confirmed := shelfMCPSubmitSettings(t, client, map[string]any{
		"library_id": library.ID, "changeset_id": draft.ID, "revision": draft.Revision, "confirmed": true,
		"decisions": []map[string]string{{"item_id": "settings", "action": "apply"}},
	})
	require.Equal(t, "confirmed", confirmed.Status)
	for _, response := range []types.ShelfChangeset{draft, confirmed} {
		require.Len(t, response.Items, 1)
		item := response.Items[0]
		require.Equal(t, "External parser", item.Operation.Library.ShelfConfig.Parsers[0].Name)
		require.Contains(t, string(item.Before), "External parser")
		require.Contains(t, string(item.After), "External parser")
	}
	var saved types.Library
	f.request(http.MethodGet, "/libraries/"+library.ID, nil, http.StatusOK, &saved)
	expected := library.ShelfConfig
	expected.Regions = regions
	require.Equal(t, expected, saved.ShelfConfig)

	guide, err := client.CallTool(t.Context(), &mcp.CallToolParams{Name: "shelf_guide", Arguments: map[string]string{"library_id": library.ID}})
	require.NoError(t, err)
	require.False(t, guide.IsError, "%+v", guide)
	require.Contains(t, string(shelfMCPSettingsResult(t, guide)), "Japan")
}

// Medium spec, ADR 0032: explicit empty parsers replace the complete group.
func TestShelfMCPConfigureClearsExplicitEmptyParserGroup(t *testing.T) {
	f, library, client := shelfMCPParserFixture(t)
	operation := shelfMCPConfigureOperation(library, map[string]any{"shelf_config": map[string]any{
		"regions": library.ShelfConfig.Regions, "parsers": []types.ShelfParser{},
	}})
	args := shelfMCPSettingsSubmitArgs(library, operation)
	args["confirmed"] = true
	result := shelfMCPSubmitSettings(t, client, args)
	require.Equal(t, "confirmed", result.Status)
	var saved types.Library
	f.request(http.MethodGet, "/libraries/"+library.ID, nil, http.StatusOK, &saved)
	require.Empty(t, saved.ShelfConfig.Parsers)
	require.Empty(t, saved.ShelfConfig.DefaultParser)
	require.Empty(t, saved.ShelfConfig.ParserRules)
	require.Equal(t, library.ShelfConfig.MaxFileBytes, saved.ShelfConfig.MaxFileBytes)
}

// Medium spec, ADR 0032: supplying one group member uses the normal group validation.
func TestShelfMCPConfigureRejectsParserGroupWithoutDefault(t *testing.T) {
	f, library, client := shelfMCPParserFixture(t)
	operation := shelfMCPConfigureOperation(library, map[string]any{"shelf_config": map[string]any{
		"regions": library.ShelfConfig.Regions, "parsers": library.ShelfConfig.Parsers,
	}})
	args := shelfMCPSettingsSubmitArgs(library, operation)
	args["confirmed"] = true
	args["decisions"] = []map[string]string{{"item_id": "settings", "action": "apply"}}
	result := shelfMCPError(t, client, "shelf_submit", args)
	require.Contains(t, string(shelfMCPSettingsResult(t, result)), "default parser must reference a configured parser")

	var saved types.Library
	f.request(http.MethodGet, "/libraries/"+library.ID, nil, http.StatusOK, &saved)
	require.Equal(t, library.ShelfConfig, saved.ShelfConfig)
}

// Medium spec, ADR 0032: replacements preserve an omitted parser group and
// accept an explicit zero max_file_bytes independently.
func TestShelfMCPConfigureReplacementAppliesParserPreservationRule(t *testing.T) {
	f, library, client := shelfMCPParserFixture(t)
	draft := shelfMCPSubmitSettings(t, client, shelfMCPSettingsSubmitArgs(library,
		shelfMCPConfigureOperation(library, map[string]any{"description": "Initial proposal"})))
	require.Nil(t, draft.Items[0].Operation.Library.ShelfConfig)

	replacement := shelfMCPConfigureOperation(library, map[string]any{"shelf_config": map[string]any{
		"regions": library.ShelfConfig.Regions, "max_file_bytes": 0,
	}})
	confirmed := shelfMCPSubmitSettings(t, client, map[string]any{
		"library_id": library.ID, "changeset_id": draft.ID, "revision": draft.Revision, "confirmed": true,
		"decisions": []map[string]any{{"item_id": "settings", "action": "replace", "replacement": replacement}},
	})
	require.Equal(t, "confirmed", confirmed.Status)
	require.Equal(t, "External parser", confirmed.Items[0].Operation.Library.ShelfConfig.Parsers[0].Name)
	var saved types.Library
	f.request(http.MethodGet, "/libraries/"+library.ID, nil, http.StatusOK, &saved)
	expected := library.ShelfConfig
	expected.MaxFileBytes = 0
	require.Equal(t, expected, saved.ShelfConfig)
}

// Medium spec, task 25: the MCP operation contract accepts the same nonblocking
// column feedback as HTTP and requires an explicit acknowledgement decision.
func TestShelfMCPSubmitAcknowledgesUnmappedColumnNotice(t *testing.T) {
	f, library, nodes := shelfModelSetup(t)
	client := f.connect(t, "2025-11-25")
	var before, after types.EntityDetail
	f.request(http.MethodGet, "/entities/"+shelfNode(nodes, "model"), nil, http.StatusOK, &before)
	var result types.ShelfChangeset
	mcpCall(t, client, "shelf_submit", map[string]any{
		"library_id": library.ID, "source": map[string]any{"type": "agent", "agent_name": "Synthetic importer"}, "confirmed": true,
		"operations": []any{map[string]any{"id": "column", "type": "import_notice", "issues": []any{map[string]any{"type": "unmapped_column", "details": map[string]any{"worksheet": "Map", "column": "F", "header": "Original notes", "nonempty_rows": 1, "examples": []string{"Original content"}}}}}},
		"decisions":  []any{map[string]any{"item_id": "column", "action": "apply"}},
	}, &result)
	require.Equal(t, "confirmed", result.Status)
	require.Equal(t, "unmapped_column", result.Items[0].Conflicts[0].Type)
	f.request(http.MethodGet, "/entities/"+shelfNode(nodes, "model"), nil, http.StatusOK, &after)
	require.Equal(t, before, after)
}

func shelfMCPError(t *testing.T, client *mcp.ClientSession, name string, input any) *mcp.CallToolResult {
	t.Helper()
	result, err := client.CallTool(context.Background(), &mcp.CallToolParams{Name: name, Arguments: input})
	require.NoError(t, err)
	require.True(t, result.IsError, "expected %s to fail", name)
	return result
}

// Medium spec, task 21: confirmed submit applies a previously displayed draft
// once, retaining its identity, source and revision protection.
func TestShelfMCPSubmitConfirmsReviewedProposal(t *testing.T) {
	f, library := newProductShelfFixture(t)
	client := f.connect(t, "2025-11-25")
	var draft types.ShelfChangeset
	mcpCall(t, client, "shelf_submit", map[string]any{"library_id": library.ID, "source": map[string]any{"type": "agent", "agent_name": "Synthetic assistant"}, "operations": []any{
		map[string]any{"id": "line", "type": "create_entity", "entity": map[string]any{"name": " Reviewed MCP line ", "kind": "product_line"}},
	}}, &draft)
	id := draft.Items[0].EntityID
	input := map[string]any{"library_id": library.ID, "changeset_id": draft.ID, "revision": draft.Revision, "decisions": []any{map[string]any{"item_id": "line", "action": "apply"}}}
	var reviewed types.ShelfChangeset
	mcpCall(t, client, "shelf_submit", input, &reviewed)
	require.Equal(t, "pending", reviewed.Status)
	require.Greater(t, reviewed.Revision, draft.Revision)
	var found types.ShelfFindResult
	mcpCall(t, client, "shelf_find", map[string]any{"library_id": library.ID, "q": "Reviewed MCP line"}, &found)
	require.Zero(t, found.Total)
	input["confirmed"] = true
	shelfMCPError(t, client, "shelf_submit", input)
	input["revision"] = reviewed.Revision
	mcpCall(t, client, "shelf_submit", input, &reviewed)
	require.Equal(t, draft.ID, reviewed.ID)
	require.Equal(t, "confirmed", reviewed.Status)
	var detail types.ShelfNodeDetail
	mcpCall(t, client, "shelf_get", map[string]any{"library_id": library.ID, "node_id": id}, &detail)
	require.Equal(t, " Reviewed MCP line ", detail.Entity.CanonicalName)
	var history types.OperationLogPage
	f.request(http.MethodGet, "/entities/"+id+"/history", nil, http.StatusOK, &history)
	require.Len(t, history.Items, 1)
	require.Equal(t, draft.ID, history.Items[0].ChangesetID)
	require.Equal(t, "agent", history.Items[0].Source.Type)
	require.Equal(t, "Synthetic assistant", history.Items[0].Source.AgentName)
	require.Contains(t, history.Items[0].Actor, "api_key:")
	input["revision"] = reviewed.Revision
	shelfMCPError(t, client, "shelf_submit", input)
}

// Medium spec, task 21: explicit confirmation may create and atomically apply
// a fully specified changeset without a separate saved review.
func TestShelfMCPSubmitExplicitConfirmationAppliesChanges(t *testing.T) {
	f, library := newProductShelfFixture(t)
	client := f.connect(t, "2025-11-25")
	var saved types.ShelfChangeset
	mcpCall(t, client, "shelf_submit", map[string]any{"library_id": library.ID, "source": map[string]any{"type": "agent", "agent_name": "Synthetic assistant"}, "confirmed": true, "operations": []any{
		map[string]any{"id": "line", "type": "create_entity", "entity": map[string]any{"name": "Confirmed MCP line", "kind": "product_line"}},
	}}, &saved)
	require.Equal(t, "confirmed", saved.Status)
	var detail types.ShelfNodeDetail
	mcpCall(t, client, "shelf_get", map[string]any{"library_id": library.ID, "node_id": saved.Items[0].EntityID}, &detail)
	require.Equal(t, "Confirmed MCP line", detail.Entity.CanonicalName)
}

// Medium spec, task 21 / ADR 0023: confirmation cannot infer an uncertain
// meaning, exposes the conflict, and rolls back the whole proposed batch.
func TestShelfMCPSubmitUncertainMeaningRequiresDecision(t *testing.T) {
	f, library := newProductShelfFixture(t)
	client := f.connect(t, "2025-11-25")
	var draft types.ShelfChangeset
	mcpCall(t, client, "shelf_submit", map[string]any{"library_id": library.ID, "source": map[string]any{"type": "agent", "agent_name": "Synthetic assistant"}, "operations": []any{
		map[string]any{"id": "good", "type": "create_entity", "entity": map[string]any{"name": "Atomic MCP line", "kind": "product_line"}},
		map[string]any{"id": "uncertain", "type": "create_entity", "entity": map[string]any{"name": "Uncertain MCP line", "kind": "product_line"}, "issues": []any{map[string]any{"type": "uncertain", "message": "Submitter must choose the meaning"}}},
	}}, &draft)
	input := map[string]any{"library_id": library.ID, "changeset_id": draft.ID, "revision": draft.Revision, "confirmed": true, "decisions": []any{
		map[string]any{"item_id": "good", "action": "apply"}, map[string]any{"item_id": "uncertain", "action": "apply"},
	}}
	result := shelfMCPError(t, client, "shelf_submit", input)
	data, err := json.Marshal(result.StructuredContent)
	require.NoError(t, err)
	var failure struct {
		Error struct {
			Code    int
			Details types.ShelfChangeset
		}
	}
	require.NoError(t, json.Unmarshal(data, &failure))
	require.Equal(t, 1005, failure.Error.Code)
	require.Equal(t, draft.ID, failure.Error.Details.ID)
	require.Contains(t, string(data), "uncertain")
	var found types.ShelfFindResult
	mcpCall(t, client, "shelf_find", map[string]any{"library_id": library.ID, "q": "MCP line"}, &found)
	require.Zero(t, found.Total)
	input["decisions"] = []any{map[string]any{"item_id": "good", "action": "apply"}, map[string]any{"item_id": "uncertain", "action": "discard"}}
	var confirmed types.ShelfChangeset
	mcpCall(t, client, "shelf_submit", input, &confirmed)
	require.Equal(t, "confirmed", confirmed.Status)
	mcpCall(t, client, "shelf_find", map[string]any{"library_id": library.ID, "q": "MCP line"}, &found)
	require.EqualValues(t, 1, found.Total)
	require.Equal(t, "Atomic MCP line", found.Items[0].CanonicalName)
}

// Medium spec, task 21: misspelled payload fields must not disappear during
// decoding and turn a different operation into a confirmed write.
func TestShelfMCPSubmitRejectsUnknownPayloadFields(t *testing.T) {
	f, library := newProductShelfFixture(t)
	client := f.connect(t, "2025-11-25")
	shelfMCPError(t, client, "shelf_submit", map[string]any{"library_id": library.ID, "source": map[string]any{"type": "agent", "agent_name": "Synthetic assistant"}, "confirmed": true, "operations": []any{
		map[string]any{"type": "configure_shelf", "library_updated_at": library.UpdatedAt, "library": map[string]any{"description": "Unexpected edit", "unknown_setting": true}},
	}})
	var result types.Library
	f.request(http.MethodGet, "/libraries/"+library.ID, nil, http.StatusOK, &result)
	require.Equal(t, library.Description, result.Description)
	var drafts types.ShelfChangesetPage
	f.request(http.MethodGet, "/libraries/"+library.ID+"/shelf/changesets", nil, http.StatusOK, &drafts)
	require.Zero(t, drafts.Total)
}

// Medium spec, task 21 / ADR 0023: get passes the selected combination and
// business time to the shared reader and retains fact evidence.
func TestShelfMCPGetReturnsSelectedFactsAndEvidence(t *testing.T) {
	f, library, nodes := shelfModelSetup(t)
	statuses := []types.ShelfSaleStatus{
		{Region: "region_a", Status: "GA", Conditions: []types.ShelfCondition{{ModuleType: "module_a", PartIDs: []string{shelfNode(nodes, "a")}}}},
		{Region: "region_a", Status: "DEV", Conditions: []types.ShelfCondition{{ModuleType: "module_a", PartIDs: []string{shelfNode(nodes, "b")}}}},
	}
	var saved types.ShelfChangeset
	f.request(http.MethodPost, "/libraries/"+library.ID+"/shelf/changesets", types.ShelfChangesetInput{Source: types.OperationSource{Type: "agent", AgentName: "Synthetic specialist"}, Confirmed: true, Operations: []types.ShelfOperation{
		{ID: "status", Type: "set_sale_statuses", EntityID: shelfNode(nodes, "model"), Revision: 1, SaleStatuses: &statuses},
	}}, http.StatusCreated, &saved)
	client := f.connect(t, "2025-11-25")
	var detail types.ShelfNodeDetail
	mcpCall(t, client, "shelf_get", map[string]any{"library_id": library.ID, "node_id": shelfNode(nodes, "model"), "as_of": " \t ", "combination": map[string]string{"module_a": shelfNode(nodes, "a"), "module_b": " "}}, &detail)
	require.True(t, detail.Recorded)
	require.Equal(t, shelfNode(nodes, "model"), detail.Entity.ID)
	require.Len(t, detail.Shelf.SaleStatuses, 1)
	require.Equal(t, "GA", detail.Shelf.SaleStatuses[0].Status)
	require.False(t, detail.AsOf.IsZero())
	found := false
	for _, fact := range detail.Facts {
		if fact.Evidence.ChangesetID == saved.ID {
			found = true
			require.Equal(t, "agent", fact.Evidence.Source.Type)
			require.Equal(t, "Synthetic specialist", fact.Evidence.Source.AgentName)
			require.NotEmpty(t, fact.Evidence.OperationLogID)
			require.False(t, fact.Evidence.EffectiveAt.IsZero())
			require.False(t, fact.Evidence.RecordedAt.IsZero())
		}
	}
	require.True(t, found, "selected facts must retain their submitting source")
	mcpCall(t, client, "shelf_get", map[string]any{"library_id": library.ID, "node_id": detail.Entity.ID, "as_of": "2000-01-01T00:00:00Z"}, &detail)
	require.False(t, detail.Recorded)
	require.Empty(t, detail.Facts)
	require.Equal(t, 2000, detail.AsOf.Year())
}

// Medium spec, task 21: query returns the full count and matching conditions
// while retaining the requested business time and partial option marker.
func TestShelfMCPQueryReturnsCountAndMatchingConditions(t *testing.T) {
	f, library, nodes := shelfModelSetup(t)
	client := f.connect(t, "2025-11-25")
	var result types.ShelfQueryResult
	mcpCall(t, client, "shelf_query", map[string]any{"library_id": library.ID, "ancestor_id": shelfNode(nodes, "line"), "limit": 1}, &result)
	require.EqualValues(t, 2, result.Total)
	require.True(t, result.Truncated)
	require.Len(t, result.Items, 1)
	at := time.Now().UTC().Format(time.RFC3339Nano)
	mcpCall(t, client, "shelf_query", map[string]any{"library_id": library.ID, "part_id": shelfNode(nodes, "a"), "as_of": at}, &result)
	require.EqualValues(t, 1, result.Total)
	require.False(t, result.Truncated)
	require.Equal(t, shelfNode(nodes, "model"), result.Items[0].Entity.ID)
	require.True(t, result.Items[0].PartialOptions)
	require.NotEmpty(t, result.Items[0].MatchingConditions)
	require.Equal(t, at, result.AsOf.Format(time.RFC3339Nano))
}

// Medium spec, ADR 0032: the MCP summary fits a batch of parameter matches
// while full MCP reads and HTTP summaries retain the complete evidence.
func TestShelfMCPQuerySlimSummaryPreservesFullAndHTTP(t *testing.T) {
	f, library, nodes := shelfModelSetup(t)
	path := "/libraries/" + library.ID
	library.EntitySchema.Fields = append(library.EntitySchema.Fields, types.EntityFieldDefinition{
		Key: "energy", Name: "Energy", Type: "number", Kinds: []string{"model"}, ProductLineIDs: []string{shelfNode(nodes, "line")},
	})
	f.request(http.MethodPut, path, map[string]any{"entity_schema": library.EntitySchema}, http.StatusOK, nil)

	const modelCount = 20
	operations := make([]types.ShelfOperation, 0, 2*modelCount)
	for i := range modelCount {
		id := fmt.Sprintf("m%02d", i)
		model := &types.ManagedEntityInput{Name: fmt.Sprintf("Model %02d", i), Kind: "model"}
		if i == 0 {
			model.Code, model.Description, model.Aliases = "M00", "Compact", []string{"First model"}
		}
		operations = append(operations,
			types.ShelfOperation{ID: id, Type: "create_entity", Entity: model},
			types.ShelfOperation{ID: id + "_parent", Type: "save_relation", Relation: &types.ManagedRelationInput{
				SubjectID: "$" + id, ObjectID: shelfNode(nodes, "product"), RelationType: "belongs_to",
			}},
		)
	}
	source := types.OperationSource{Type: "agent", AgentName: "Synthetic expert"}
	var models types.ShelfChangeset
	f.request(http.MethodPost, path+"/shelf/changesets", types.ShelfChangesetInput{Source: source, Confirmed: true, Operations: operations}, http.StatusCreated, &models)

	operations = operations[:0]
	for i := range modelCount {
		id := fmt.Sprintf("m%02d", i)
		parameters := map[string][]types.ShelfParameterValue{"energy": {{Value: 50 + i}}}
		operations = append(operations, types.ShelfOperation{
			ID: id, Type: "set_parameter_values", EntityID: shelfNode(models, id), Revision: 1, ParameterValues: &parameters,
		})
	}
	belowRange := map[string][]types.ShelfParameterValue{"energy": {{Value: 9}}}
	operations = append(operations, types.ShelfOperation{
		ID: "below", Type: "set_parameter_values", EntityID: shelfNode(nodes, "single"), Revision: 1, ParameterValues: &belowRange,
	})
	var saved types.ShelfChangeset
	f.request(http.MethodPost, path+"/shelf/changesets", types.ShelfChangesetInput{Source: source, Confirmed: true, Operations: operations}, http.StatusCreated, &saved)

	client := f.connect(t, "2025-11-25")
	filters := map[string]any{
		"as_of": time.Now().UTC(), "parameters": []types.ShelfParameterFilter{{Field: "energy", Min: new(float64(50))}}, "facets": true,
	}
	input := maps.Clone(filters)
	input["library_id"] = library.ID
	response, err := client.CallTool(t.Context(), &mcp.CallToolParams{Name: "shelf_query", Arguments: input})
	require.NoError(t, err)
	require.False(t, response.IsError, "%+v", response.Content)
	require.Len(t, response.Content, 1)
	summaryText := response.Content[0].(*mcp.TextContent).Text
	wire, err := json.Marshal(response.StructuredContent)
	require.NoError(t, err)
	require.JSONEq(t, string(wire), summaryText)
	var summary, httpResult map[string]any
	require.NoError(t, json.Unmarshal(wire, &summary))
	itemsJSON, err := json.Marshal(summary["items"])
	require.NoError(t, err)
	require.LessOrEqual(t, utf8.RuneCountInString(string(itemsJSON)), 400*modelCount, "summary items average at most 400 characters")
	f.request(http.MethodPost, path+"/shelf/query", filters, http.StatusOK, &httpResult)
	require.Equal(t, "summary", summary["detail"])
	require.EqualValues(t, modelCount, summary["total"])
	require.False(t, summary["truncated"].(bool))
	require.NotEmpty(t, summary["as_of"])
	require.NotEmpty(t, summary["facets"])
	require.Equal(t, []any{map[string]any{"field": "energy", "name": "Energy", "models": float64(1)}}, summary["parameter_missing"])
	summaryItems, httpItems := summary["items"].([]any), httpResult["items"].([]any)
	require.Len(t, summaryItems, modelCount)
	require.Len(t, httpItems, modelCount)
	delete(summary, "items")
	delete(httpResult, "items")
	require.Equal(t, httpResult, summary, "the top-level query result stays consistent with HTTP")

	entityKeys := []string{"id", "canonical_name", "kind", "kind_label", "description"}
	for i, raw := range summaryItems {
		item := raw.(map[string]any)
		require.ElementsMatch(t, []string{"entity", "current_stage", "recorded", "partial_options", "facts"}, slices.Collect(maps.Keys(item)))
		entity := item["entity"].(map[string]any)
		wantKeys := entityKeys
		if i == 0 {
			wantKeys = append(slices.Clone(entityKeys), "code", "aliases")
			require.Equal(t, "M00", entity["code"])
			require.Contains(t, entity["aliases"], "First model")
			require.Equal(t, "Compact", entity["description"])
		}
		require.ElementsMatch(t, wantKeys, slices.Collect(maps.Keys(entity)))
		require.Equal(t, shelfNode(models, fmt.Sprintf("m%02d", i)), entity["id"])
		require.Equal(t, true, item["recorded"])
		facts := item["facts"].([]any)
		require.Len(t, facts, 1)
		fact := facts[0].(map[string]any)
		require.ElementsMatch(t, []string{"field", "value", "conditions", "partial_options", "origin", "origin_label", "evidence"}, slices.Collect(maps.Keys(fact)))
		require.Equal(t, "energy", fact["field"])
		require.EqualValues(t, 50+i, fact["value"])
		require.Equal(t, map[string]any{"source": map[string]any{"type": source.Type, "agent_name": source.AgentName}}, fact["evidence"])
	}

	httpItem := httpItems[0].(map[string]any)
	httpEntity := httpItem["entity"].(map[string]any)
	require.Equal(t, library.ID, httpEntity["library_id"])
	require.Contains(t, httpEntity, "space_id")
	require.Contains(t, httpEntity, "revision")
	require.Contains(t, httpEntity, "created_at")
	require.Contains(t, httpItem, "matching_conditions")
	require.Equal(t, summary["as_of"], httpItem["as_of"])
	httpFact := httpItem["facts"].([]any)[0].(map[string]any)
	require.Equal(t, httpEntity["id"], httpFact["entity_id"])
	evidence := httpFact["evidence"].(map[string]any)
	require.Equal(t, saved.ID, evidence["changeset_id"])
	for _, key := range []string{"snapshot_id", "operation_log_id", "effective_at", "recorded_at"} {
		require.NotEmpty(t, evidence[key], key)
	}

	input["detail"], input["limit"] = "full", 1
	var full types.ShelfQueryResult
	mcpCall(t, client, "shelf_query", input, &full)
	require.Equal(t, "full", full.Detail)
	require.EqualValues(t, modelCount, full.Total)
	require.Len(t, full.Items, 1)
	row := full.Items[0]
	require.NotNil(t, row.Shelf)
	require.NotEmpty(t, row.Entity.Attributes)
	require.Equal(t, library.ID, row.Entity.LibraryID)
	require.NotZero(t, row.Entity.SpaceID)
	require.NotZero(t, row.Entity.Revision)
	require.False(t, row.Entity.CreatedAt.IsZero())
	require.Equal(t, full.AsOf, row.AsOf)
	var parameter *types.ShelfFact
	for _, fact := range row.Facts {
		if fact.Field == "energy" {
			parameter = &fact
			break
		}
	}
	require.NotNil(t, parameter)
	require.Equal(t, row.Entity.ID, parameter.EntityID)
	require.Equal(t, saved.ID, parameter.Evidence.ChangesetID)
	require.Equal(t, evidence["snapshot_id"], parameter.Evidence.SnapshotID)
	require.Equal(t, evidence["operation_log_id"], parameter.Evidence.OperationLogID)
}

// Medium spec, ADR 0032: selecting a guide scope controls the returned
// maintenance data, and query scope cannot select a node.
func TestShelfMCPGuideQueryScopeProjectsLookupValues(t *testing.T) {
	f, library, nodes := shelfModelSetup(t)
	client := f.connect(t, "2025-11-25")
	var defaults, full, query map[string]any
	mcpCall(t, client, "shelf_guide", map[string]any{"library_id": library.ID}, &defaults)
	require.NotEmpty(t, defaults["rules"])
	require.NotEmpty(t, defaults["import_fields"])
	require.Contains(t, defaults, "import_plans")
	mcpCall(t, client, "shelf_guide", map[string]any{"library_id": library.ID, "scope": "full"}, &full)
	delete(defaults, "as_of")
	delete(full, "as_of")
	require.Equal(t, defaults, full)

	mcpCall(t, client, "shelf_guide", map[string]any{"library_id": library.ID, "scope": "query"}, &query)
	require.ElementsMatch(t, []string{"library_id", "library_updated_at", "as_of", "values"}, slices.Collect(maps.Keys(query)))
	require.Equal(t, library.ID, query["library_id"])
	require.Equal(t, defaults["library_updated_at"], query["library_updated_at"])
	require.NotEmpty(t, query["as_of"])
	values, fullValues := query["values"].(map[string]any), defaults["values"].(map[string]any)
	lookupKeys := []string{"kinds", "fields", "regions", "markets", "stages", "module_types", "standards", "sale_statuses"}
	require.ElementsMatch(t, append(slices.Clone(lookupKeys), "product_lines"), slices.Collect(maps.Keys(values)))
	for _, key := range lookupKeys {
		require.Equal(t, fullValues[key], values[key], key)
	}
	require.Equal(t, []any{map[string]any{"id": shelfNode(nodes, "line"), "canonical_name": "Synthetic line"}}, values["product_lines"])
	rejected := shelfMCPError(t, client, "shelf_guide", map[string]any{"library_id": library.ID, "scope": "query", "node_id": shelfNode(nodes, "model")})
	require.Contains(t, rejected.Content[0].(*mcp.TextContent).Text, "scope=query cannot be combined with node_id")
}

// Status questions over MCP: any region (region omitted), planned retirement and
// missing records use the same filters as the status table; a display name in
// place of a region key gets an error naming the configured keys.
func TestShelfMCPQueryStatusFilters(t *testing.T) {
	f, library, nodes := shelfModelSetup(t)
	statuses := []types.ShelfSaleStatus{{Region: "region_a", Status: "GA", PlannedEOM: true}}
	f.request(http.MethodPost, "/libraries/"+library.ID+"/shelf/changesets", types.ShelfChangesetInput{Source: types.OperationSource{Type: "web"}, Confirmed: true, Operations: []types.ShelfOperation{{ID: "status", Type: "set_sale_statuses", EntityID: shelfNode(nodes, "model"), Revision: 1, SaleStatuses: &statuses}}}, http.StatusCreated, nil)
	client := f.connect(t, "2025-11-25")
	for name, filter := range map[string]map[string]any{
		"any region":         {"status": "GA"},
		"planned retirement": {"planned_eom": true},
		"no record anywhere": {"no_record": true},
	} {
		var result types.ShelfQueryResult
		mcpCall(t, client, "shelf_query", map[string]any{"library_id": library.ID, "sale_statuses": []any{filter}}, &result)
		require.EqualValues(t, 1, result.Total, name)
		want := shelfNode(nodes, "model")
		if filter["no_record"] == true {
			want = shelfNode(nodes, "single")
		}
		require.Equal(t, want, result.Items[0].Entity.ID, name)
	}
	response, err := client.CallTool(context.Background(), &mcp.CallToolParams{Name: "shelf_query", Arguments: map[string]any{"library_id": library.ID, "sale_statuses": []any{map[string]any{"region": "Region A", "status": "GA"}}}})
	require.NoError(t, err)
	require.True(t, response.IsError)
	require.Contains(t, response.Content[0].(*mcp.TextContent).Text, "region_a")
}

func TestShelfMCPQueryBlankCertificationFiltersRespectRegionIntent(testRun *testing.T) {
	f, library, nodes := shelfModelSetup(testRun)
	configureCertificationStandards(f, &library)
	planned := time.Now().AddDate(0, 0, -2).Format(time.DateOnly)
	operations := []types.ShelfOperation{
		{ID: "unscoped", Type: "create_certification", Certification: &types.ShelfCertificationInput{Name: "Delayed unscoped certificate", ShelfCertification: types.ShelfCertification{
			OwnerID: shelfNode(nodes, "model"), Standard: "standard_a", CertificationObject: "Container", Progress: "进行中", PlannedDate: planned,
		}}},
		{ID: "regional", Type: "create_certification", Certification: &types.ShelfCertificationInput{Name: "Delayed regional certificate", ShelfCertification: types.ShelfCertification{
			OwnerID: shelfNode(nodes, "single"), Standard: "standard_a", CertificationObject: "Container", Region: "region_a", Progress: "进行中", PlannedDate: planned,
		}}},
	}
	path := "/libraries/" + library.ID + "/shelf"
	f.request(http.MethodPost, path+"/changesets", types.ShelfChangesetInput{Source: types.OperationSource{Type: "web"}, Confirmed: true, Operations: operations}, http.StatusCreated, nil)
	client := f.connect(testRun, "2025-11-25")
	var statusOnly types.ShelfQueryResult
	mcpCall(testRun, client, "shelf_query", map[string]any{"library_id": library.ID, "certification": map[string]any{"status": "delayed"}, "limit": 1}, &statusOnly)
	require.NotNil(testRun, statusOnly.CertificationTotal)
	require.EqualValues(testRun, 2, *statusOnly.CertificationTotal)

	certification := map[string]any{"progress": "", "region": "", "standard": "", "status": "delayed"}
	input := map[string]any{
		"library_id": library.ID, "ancestor_id": "", "as_of": "", "certification": certification,
		"composition": []any{}, "detail": "summary", "document_gaps": false, "facets": false,
		"limit": 1, "offset": 0, "parameters": []any{}, "part_id": "", "sale_statuses": []any{},
	}
	var padded types.ShelfQueryResult
	mcpCall(testRun, client, "shelf_query", input, &padded)
	require.Equal(testRun, statusOnly.CertificationTotal, padded.CertificationTotal)

	certification["no_region"] = true
	var unscoped types.ShelfQueryResult
	mcpCall(testRun, client, "shelf_query", input, &unscoped)
	require.NotNil(testRun, unscoped.CertificationTotal)
	require.EqualValues(testRun, 1, *unscoped.CertificationTotal)
	require.Len(testRun, unscoped.Items, 1)
	require.Equal(testRun, shelfNode(nodes, "model"), unscoped.Items[0].Entity.ID)

	var httpResult types.ShelfQueryResult
	f.request(http.MethodPost, path+"/query", map[string]any{"certification": map[string]any{"status": "delayed", "region": ""}}, http.StatusOK, &httpResult)
	require.Equal(testRun, unscoped.CertificationTotal, httpResult.CertificationTotal)
	f.request(http.MethodPost, path+"/query", map[string]any{"certification": map[string]any{"status": "delayed", "progress": ""}}, http.StatusOK, &httpResult)
	require.NotNil(testRun, httpResult.CertificationTotal)
	require.Zero(testRun, *httpResult.CertificationTotal)
}
