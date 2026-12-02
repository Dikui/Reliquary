package mcpserver

import (
	"io/fs"
	"regexp"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/stretchr/testify/require"
	"reliquary/internal/application/service"
	"reliquary/internal/diagnostics"
	"reliquary/skills"
)

// Small spec, ADR 0026: the embedded skill refers to tools discoverable by MCP.
func TestMCPSkillToolReferences(t *testing.T) {
	// Register the production tools. Discovery needs no live services.
	server := mcp.NewServer(&mcp.Implementation{Name: "reliquary", Version: "1"}, nil)
	registerTools(server, Services{
		Libraries: catalogFixture{}, Entities: new(service.EntityService), Graph: new(service.GraphSearchService),
		Diagnostics: new(diagnostics.Service), ContentChecks: new(service.ContentCheckService),
	})
	client := connectInMemoryMCP(t, server)
	listed, err := client.ListTools(t.Context(), nil)
	require.NoError(t, err)
	require.Empty(t, listed.NextCursor, "check all tools if tools/list becomes paginated")
	tools := make(map[string]bool, len(listed.Tools))
	for _, tool := range listed.Tools {
		tools[tool.Name] = true
	}
	// Only parameters, response fields and literal values may bypass tools/list.
	allowed := strings.Fields(`
		acquisition asset_id author candidates cannot_be_fact confirmed content current_result cursor
		data description edges end entity entity_ids entry_id evidence findings global has_update hops
		id identifier images involved items kind latest_entry_id length libraries library library_id
		limit locations mode next_cursor next_offset offset page pending_sync published_at published_from
		published_to publisher query quote reason rerank_status results since source_ref source_unverified
		source_url sources start status target target_ids topic_ids total truncated urls url
		vector_unavailable workflow
		applied confirmation_required conflict discarded duplicate extracted in_library model_written
		needs_selection not_found pending_review result_error
		approval_policy jp no_record planned_eom shelf_node_ids min detail document_gaps gap has_gaps facets parameter_missing
		configure_shelf save_import_plan decisions origin file file_date plan_key overseas_sales checklist_markets_by_region
		checklist_markets checklist_skipped_reason necessity scope values as_of
		certification certification_total no_region facts field entity_id standard_name origin_label summary
		new modified uncertain suspected_same cross_kind_same_name disappeared unparseable
		required_missing cross_table_contradiction revision_conflict unmapped_column defer keep retire
		range transpose uncovered_content no_cell_part
	`)
	for _, identifier := range allowed {
		require.False(t, tools[identifier], "whitelist must not hide a registered tool: %s", identifier)
	}
	whitelist := make(map[string]bool, len(allowed))
	for _, identifier := range allowed {
		whitelist[identifier] = true
	}
	workflows, err := fs.Glob(skills.Files, "reliquary/workflows/*.md")
	require.NoError(t, err)
	require.NotEmpty(t, workflows)
	files := append([]string{"reliquary/SKILL.md", "reliquary/rules.md"}, workflows...)
	identifier := regexp.MustCompile("`([a-z][a-z0-9_]*)(?:=[^`\\r\\n]+)?`")
	for _, filename := range files {
		t.Run(filename, func(t *testing.T) {
			data, err := skills.Files.ReadFile(filename)
			require.NoError(t, err)
			for _, match := range identifier.FindAllStringSubmatch(string(data), -1) {
				name := match[1]
				require.True(t, tools[name] || whitelist[name], "%s references unknown tool %q; fix the tool name or explicitly whitelist a field/value", filename, name)
			}
		})
	}

	// The HTTP reference's first column contains only tool names.
	httpReference, err := skills.Files.ReadFile("reliquary/reference/http.md")
	require.NoError(t, err)
	mapping := regexp.MustCompile("(?m)^\\| `([a-z][a-z0-9_]*)` \\|")
	for _, match := range mapping.FindAllStringSubmatch(string(httpReference), -1) {
		require.True(t, tools[match[1]], "HTTP reference maps unregistered tool %q", match[1])
	}
}
