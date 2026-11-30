package router

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"reliquary/internal/types"
)

// Medium spec, shelf-showcase task 01: selection uses the deployment setting
// or the only enabled shelf in the personal space.
func TestShowcaseShelfSelectsLibrary(t *testing.T) {
	f := &managedNamesFixture{mcpFixture: newMCPFixture(t), t: t}
	t.Setenv("RELIQUARY_SHOWCASE_LIBRARY", "")

	var first, second types.Library
	requireUnavailable := func(status int, code string) {
		t.Helper()
		for _, path := range []string{"/shelf", "/overview", "/find?q=model", "/models/missing"} {
			body := showcaseCall(t, f, http.MethodGet, path, "", status)
			require.JSONEq(t, fmt.Sprintf(`{"error":%q}`, code), body, path)
		}
		body := showcaseCall(t, f, http.MethodPost, "/query", `{}`, status)
		require.JSONEq(t, fmt.Sprintf(`{"error":%q}`, code), body)
	}
	requireUnavailable(http.StatusNotFound, "showcase_library_not_found")
	f.request(http.MethodPost, "/libraries", map[string]any{
		"name": "First shelf", "directory": "first-shelf", "entity_mode": "managed", "shelf_enabled": true,
	}, http.StatusCreated, &first)
	requireShowcaseLibrary(t, showcaseRequest(t, f, http.StatusOK), first)

	f.request(http.MethodPost, "/libraries", map[string]any{
		"name": "Second shelf", "directory": "second-shelf", "entity_mode": "managed", "shelf_enabled": true,
	}, http.StatusCreated, &second)
	requireUnavailable(http.StatusConflict, "showcase_library_ambiguous")

	t.Setenv("RELIQUARY_SHOWCASE_LIBRARY", second.Directory)
	requireShowcaseLibrary(t, showcaseRequest(t, f, http.StatusOK), second)

	t.Setenv("RELIQUARY_SHOWCASE_LIBRARY", first.ID)
	requireShowcaseLibrary(t, showcaseRequest(t, f, http.StatusOK), first)

	t.Setenv("RELIQUARY_SHOWCASE_LIBRARY", f.library.Directory)
	requireUnavailable(http.StatusNotFound, "showcase_library_not_found")
}

// Medium spec, shelf-showcase task 01: the full HTTP response exposes only
// the display fields, even when internal owners, sources and files exist.
func TestShowcaseShelfReturnsOnlyDisplayFields(t *testing.T) {
	t.Setenv("RELIQUARY_SHOWCASE_LIBRARY", "")
	f, library, nodes := checklistSetup(t)
	library.ShelfConfig.Regions[0].Aliases = []string{"Internal region alias"}
	library.ShelfConfig.Standards = []types.ShelfStandard{{Key: "iec", Name: "IEC 62619"}}
	path := "/libraries/" + library.ID
	f.request(http.MethodPut, path, map[string]any{"shelf_config": library.ShelfConfig}, http.StatusOK, &library)

	lineID, modelID := shelfNode(nodes, "line"), shelfNode(nodes, "model")
	f.request(http.MethodPatch, "/entities/"+shelfNode(nodes, "product"), map[string]any{
		"revision": 1, "attributes": map[string]string{"current_stage": "final_due"},
	}, http.StatusOK, nil)

	requirement := checklistRequirement(t, f, library, "系统规格书", "", "final_due")
	checklistBind(f, library, requirement, lineID)
	checklistFile(f, library, modelID, requirement.ID, "final")
	f.request(http.MethodPost, path+"/shelf/changesets", types.ShelfChangesetInput{
		Source: types.OperationSource{Type: "web"}, Confirmed: true,
		Operations: []types.ShelfOperation{
			{ID: "statuses", Type: "set_sale_statuses", EntityID: modelID, Revision: 1, SaleStatuses: &[]types.ShelfSaleStatus{
				{Region: "region_a", Status: "GA", Raw: "GA (original)", Notes: "Regional note", PlannedEOM: true,
					Conditions: []types.ShelfCondition{{ModuleType: "module_a", PartIDs: []string{shelfNode(nodes, "a")}}}},
			}},
			{ID: "certificate", Type: "create_certification", Certification: &types.ShelfCertificationInput{
				Name: "Synthetic certificate",
				ShelfCertification: types.ShelfCertification{
					OwnerID: shelfNode(nodes, "platform"), Standard: "iec", CertificationObject: "Container",
					Region: "region_a", Progress: "已取证", Number: "Internal report number",
				},
			}},
		},
	}, http.StatusCreated, nil)

	before := time.Now()
	body := showcaseRequest(t, f, http.StatusOK)
	var timestamp struct {
		AsOf time.Time `json:"as_of"`
	}
	require.NoError(t, json.Unmarshal([]byte(body), &timestamp))
	require.WithinRange(t, timestamp.AsOf, before, time.Now())
	expected := fmt.Sprintf(`{
		"library": {"id": %q, "name": %q},
		"as_of": %q,
		"regions": [{"key":"region_a","name":"Region A"}],
		"product_lines": [{"id":%q,"name":"Synthetic line"}],
		"models": [
			{
				"id":%q,"name":"Synthetic model","product_name":"Synthetic product","platform":"Synthetic platform",
				"product_line":{"id":%q,"name":"Synthetic line"},"current_stage":"final_due",
				"sale_statuses":[{"region":"region_a","region_name":"Region A","status":"GA","raw":"GA (original)","notes":"Regional note","planned_eom":true,"conditional":true}],
				"checklist":[{"name":"系统规格书","status":"delivered","status_label":"已交","gap":false,"has_file":true}],
				"certifications":[{"standard_name":"IEC 62619","status":"obtained","region_name":"Region A","origin":"ancestor"}]
			},
			{
				"id":%q,"name":"Synthetic single","product_name":"Synthetic product","platform":"Synthetic platform",
				"product_line":{"id":%q,"name":"Synthetic line"},"current_stage":"final_due",
				"sale_statuses":[],
				"checklist":[{"name":"系统规格书","status":"missing","status_label":"缺","gap":true,"has_file":false}],
				"certifications":[{"standard_name":"IEC 62619","status":"obtained","region_name":"Region A","origin":"ancestor"}]
			}
		]
	}`, library.ID, library.Name, timestamp.AsOf.Format(time.RFC3339Nano), lineID, modelID, lineID, shelfNode(nodes, "single"), lineID)
	require.JSONEq(t, expected, body)

	var shelf struct {
		Models []json.RawMessage `json:"models"`
	}
	require.NoError(t, json.Unmarshal([]byte(body), &shelf))
	for i, id := range []string{modelID, shelfNode(nodes, "single")} {
		detail := showcaseCall(t, f, http.MethodGet, "/models/"+id, "", http.StatusOK)
		var response struct {
			AsOf  time.Time       `json:"as_of"`
			Model json.RawMessage `json:"model"`
		}
		require.NoError(t, json.Unmarshal([]byte(detail), &response))
		require.WithinRange(t, response.AsOf, timestamp.AsOf, time.Now())
		require.JSONEq(t, string(shelf.Models[i]), string(response.Model))
	}
	query := showcaseQueryPage(t, f, `{}`)
	require.Len(t, query.Models, 2)
	for i, raw := range shelf.Models {
		var want map[string]any
		require.NoError(t, json.Unmarshal(raw, &want))
		delete(want, "checklist")
		want["checklist_gap_count"] = float64(i) // First model has a file, second is missing it.
		require.Equal(t, want, query.Models[i])
	}
}

// Medium spec, showcase-chat task 06 / ADR 0031: overview counts displayed
// models, and find and detail only resolve identities in the selected snapshot.
func TestShowcaseOverviewAndFindOnlyExposeSelectedShelf(t *testing.T) {
	f, library, nodes := shelfModelSetup(t)
	var other types.Library
	f.request(http.MethodPost, "/libraries", map[string]any{
		"name": "Other shelf", "directory": "other-shelf", "entity_mode": "managed", "shelf_enabled": true,
	}, http.StatusCreated, &other)
	var outside, emptyLine types.Entity
	f.request(http.MethodPost, "/libraries/"+other.ID+"/entities", map[string]any{"kind": "model", "name": "Synthetic outside"}, http.StatusCreated, &outside)
	f.request(http.MethodPost, "/libraries/"+library.ID+"/entities", map[string]any{"kind": "product_line", "name": "Empty line"}, http.StatusCreated, &emptyLine)
	modelID, lineID := shelfNode(nodes, "model"), shelfNode(nodes, "line")
	f.request(http.MethodPatch, "/entities/"+modelID, map[string]any{
		"revision": 1, "code": "SYN-06", "aliases": []string{"Public lookup alias"},
	}, http.StatusOK, nil)
	t.Setenv("RELIQUARY_SHOWCASE_LIBRARY", library.Directory)
	otherSelector := "library_id=" + url.QueryEscape(other.ID)
	overview := showcaseCall(t, f, http.MethodGet, "/overview?"+otherSelector, "", http.StatusOK)
	var timestamp struct {
		AsOf time.Time `json:"as_of"`
	}
	require.NoError(t, json.Unmarshal([]byte(overview), &timestamp))
	require.NotZero(t, timestamp.AsOf)
	require.JSONEq(t, fmt.Sprintf(`{
		"library":{"id":%q,"name":%q}, "as_of":%q,
		"regions":[{"key":"region_a","name":"Region A"}],
		"product_lines":[{"id":%q,"name":"Empty line","model_count":0},{"id":%q,"name":"Synthetic line","model_count":2}],
		"model_total":2
	}`, library.ID, library.Name, timestamp.AsOf.Format(time.RFC3339Nano), emptyLine.ID, lineID), overview)

	model := fmt.Sprintf(`{"id":%q,"name":"Synthetic model","kind":"model"}`, modelID)
	line := fmt.Sprintf(`{"id":%q,"name":"Synthetic line","kind":"product_line"}`, lineID)
	single := fmt.Sprintf(`{"id":%q,"name":"Synthetic single","kind":"model"}`, shelfNode(nodes, "single"))
	for _, tc := range []struct {
		query, items string
		truncated    bool
	}{
		{"q=synthetic&limit=1&" + otherSelector, line, true},
		{"q=synthetic&limit=3&" + otherSelector, line + "," + model + "," + single, false},
		{"q=PUBLIC+LOOKUP", model, false},
		{"q=syn-06", model, false},
		{"q=outside&" + otherSelector, "", false},
		{"q=synthetic+platform", "", false},
	} {
		body := showcaseCall(t, f, http.MethodGet, "/find?"+tc.query, "", http.StatusOK)
		var timestamp struct {
			AsOf time.Time `json:"as_of"`
		}
		require.NoError(t, json.Unmarshal([]byte(body), &timestamp))
		require.NotZero(t, timestamp.AsOf)
		require.JSONEq(t, fmt.Sprintf(`{"as_of":%q,"items":[%s],"truncated":%t}`,
			timestamp.AsOf.Format(time.RFC3339Nano), tc.items, tc.truncated), body, tc.query)
	}
	for _, id := range []string{shelfNode(nodes, "a"), shelfNode(nodes, "product"), shelfNode(nodes, "platform"), lineID, outside.ID, "missing"} {
		showcaseCall(t, f, http.MethodGet, "/models/"+id+"?"+otherSelector, "", http.StatusNotFound)
	}
	page := showcaseQueryPage(t, f, `{}`)
	require.Equal(t, 2, page.Total)
	for _, row := range page.Models {
		require.NotEqual(t, outside.ID, row["id"])
	}
}

// Medium spec, showcase-chat task 06 / ADR 0031: matches intersect at model level,
// even when a sale state and a certification apply to different optional parts.
func TestShowcaseQueryIntersectsDisplayedConditions(t *testing.T) {
	t.Setenv("RELIQUARY_SHOWCASE_LIBRARY", "")
	f, l, nodes := checklistSetup(t)
	l.ShelfConfig.Standards = []types.ShelfStandard{{Key: "iec", Name: "IEC 62619", Aliases: []string{"IEC alias"}}}
	path := "/libraries/" + l.ID
	f.request(http.MethodPut, path, map[string]any{"shelf_config": l.ShelfConfig}, http.StatusOK, &l)
	modelID, singleID, lineID := shelfNode(nodes, "model"), shelfNode(nodes, "single"), shelfNode(nodes, "line")
	f.request(http.MethodPatch, "/entities/"+shelfNode(nodes, "product"), map[string]any{
		"revision": 1, "attributes": map[string]string{"current_stage": "final_due"},
	}, http.StatusOK, nil)
	requirement := checklistRequirement(t, f, l, "Required document", "", "final_due")
	checklistBind(f, l, requirement, lineID)
	checklistFile(f, l, singleID, requirement.ID, "final")
	f.request(http.MethodPost, path+"/shelf/changesets", types.ShelfChangesetInput{
		Source: types.OperationSource{Type: "web"}, Confirmed: true,
		Operations: []types.ShelfOperation{
			{ID: "statuses", Type: "set_sale_statuses", EntityID: modelID, Revision: 1, SaleStatuses: &[]types.ShelfSaleStatus{
				{Region: "region_a", Status: "GA", PlannedEOM: true, Conditions: []types.ShelfCondition{{ModuleType: "module_a", PartIDs: []string{shelfNode(nodes, "a")}}}},
				{Region: "region_a", Status: "DEV", Conditions: []types.ShelfCondition{{ModuleType: "module_a", PartIDs: []string{shelfNode(nodes, "b")}}}},
			}},
			{ID: "certificate", Type: "create_certification", Certification: &types.ShelfCertificationInput{
				Name: "Synthetic option certificate", ShelfCertification: types.ShelfCertification{
					OwnerID: shelfNode(nodes, "b"), Standard: "iec", CertificationObject: "Container", Region: "region_a", Progress: "已取证",
				},
			}},
		},
	}, http.StatusCreated, nil)

	ga := `{"region":"region_a","status":"GA","planned_eom":true}`
	dev := `{"region":"region_a","status":"DEV","planned_eom":false}`
	noRecord := `{"region":"region_a","no_record":true}`
	cert := `{"standard":"IEC 62619","region":"region_a","status":"obtained"}`
	for _, input := range []string{
		`{"sale_statuses":[` + ga + `]}`,
		`{"sale_statuses":[` + dev + `]}`,
		`{"certification":` + cert + `}`,
		`{"document_gaps":true}`,
		fmt.Sprintf(`{"product_line_id":%q,"sale_statuses":[%s,%s],"certification":%s,"document_gaps":true}`, lineID, ga, dev, cert),
	} {
		result := showcaseQueryPage(t, f, input)
		require.Equal(t, 1, result.Total, input)
		require.False(t, result.Truncated, input)
		require.Len(t, result.Models, 1, input)
		require.Equal(t, modelID, result.Models[0]["id"], input)
		require.EqualValues(t, 1, result.Models[0]["checklist_gap_count"], input)
	}
	for _, input := range []string{
		`{"product_line_id":"unknown"}`,
		`{"certification":{"standard":"IEC alias"}}`,
		`{"certification":{"standard":"IEC"}}`,
		`{"certification":{"status":"delayed"}}`,
		`{"sale_statuses":[{"region":"region_a","status":"GA","planned_eom":false}]}`,
		`{"sale_statuses":[` + ga + `,` + noRecord + `]}`,
	} {
		result := showcaseQueryPage(t, f, input)
		require.Zero(t, result.Total, input)
		require.Equal(t, []map[string]any{}, result.Models, input)
	}
	result := showcaseQueryPage(t, f, `{"sale_statuses":[`+noRecord+`]}`)
	require.Equal(t, 1, result.Total)
	require.Len(t, result.Models, 1)
	require.Equal(t, singleID, result.Models[0]["id"])
	require.Equal(t, 2, showcaseQueryPage(t, f, fmt.Sprintf(`{"product_line_id":%q,"document_gaps":false}`, lineID)).Total)
	for _, input := range []string{
		`{"library_id":"other"}`, `{"sale_statuses":[{"conditions":[]}]}`, `{"certification":{"progress":"已取证"}}`,
		`{"sale_statuses":[{"no_record":true,"status":"GA"}]}`,
		`{"limit":101}`, `{"offset":-1}`, `{} {}`, `null`,
	} {
		showcaseCall(t, f, http.MethodPost, "/query", input, http.StatusBadRequest)
	}
}

// Medium spec, shelf-showcase task 01: a snapshot returns every model, and
// missing optional values serialize as empty arrays and strings.
func TestShowcaseShelfReturnsModelsAcrossPages(t *testing.T) {
	const modelCount = 101
	t.Setenv("RELIQUARY_SHOWCASE_LIBRARY", "")
	f, library := newProductShelfFixture(t)
	operations := make([]types.ShelfOperation, 0, modelCount)
	for i := range modelCount {
		name := fmt.Sprintf("Model %03d", i)
		operations = append(operations, types.ShelfOperation{
			ID: fmt.Sprintf("model-%03d", i), Type: "create_entity",
			Entity: &types.ManagedEntityInput{Kind: "model", Name: name},
		})
	}
	var saved types.ShelfChangeset
	f.request(http.MethodPost, "/libraries/"+library.ID+"/shelf/changesets", types.ShelfChangesetInput{
		Source: types.OperationSource{Type: "web"}, Confirmed: true, Operations: operations,
	}, http.StatusCreated, &saved)

	var snapshot types.ShowcaseShelf
	require.NoError(t, json.Unmarshal([]byte(showcaseRequest(t, f, http.StatusOK)), &snapshot))
	require.Equal(t, []types.ShowcaseRegion{}, snapshot.Regions)
	require.Equal(t, []types.ShowcaseNamedEntity{}, snapshot.ProductLines)
	require.Len(t, snapshot.Models, len(operations))
	for i, model := range snapshot.Models {
		require.Equal(t, types.ShowcaseModel{
			ID: shelfNode(saved, operations[i].ID), Name: operations[i].Entity.Name,
			SaleStatuses: []types.ShowcaseSaleStatus{}, Checklist: []types.ShowcaseChecklistItem{},
			Certifications: []types.ShowcaseCertification{},
		}, model)
	}
	t.Run("find limits", func(t *testing.T) {
		for _, tc := range []struct {
			query string
			want  int
		}{{"q=Model", 20}, {"q=Model&limit=50", 50}} {
			var result struct {
				Items     []types.ShowcaseNamedEntity `json:"items"`
				Truncated bool                        `json:"truncated"`
			}
			body := showcaseCall(t, f, http.MethodGet, "/find?"+tc.query, "", http.StatusOK)
			require.NoError(t, json.Unmarshal([]byte(body), &result))
			require.Len(t, result.Items, tc.want)
			require.True(t, result.Truncated)
		}
		showcaseCall(t, f, http.MethodGet, "/find?q=Model&limit=51", "", http.StatusBadRequest)
	})
	t.Run("query pagination", func(t *testing.T) {
		for _, tc := range []struct {
			body, first string
			count       int
		}{{`{}`, "Model 000", 50}, {`{"limit":100,"offset":1}`, "Model 001", 100}, {`{"offset":102}`, "", 0}} {
			page := showcaseQueryPage(t, f, tc.body)
			require.Len(t, page.Models, tc.count)
			require.Equal(t, modelCount, page.Total)
			require.True(t, page.Truncated)
			if tc.count > 0 {
				require.Equal(t, tc.first, page.Models[0]["name"])
			}
		}
	})
}

func showcaseRequest(t *testing.T, f *managedNamesFixture, status int) string {
	t.Helper()
	return showcaseCall(t, f, http.MethodGet, "/shelf", "", status)
}

func showcaseCall(t *testing.T, f *managedNamesFixture, method, path, body string, status int) string {
	t.Helper()
	response := personalRequest(t, NewRouter(f.params), method, "/api/v1/showcase"+path, body, "", false)
	require.Equal(t, status, response.Code, response.Body.String())
	return response.Body.String()
}

type showcaseQueryResponse struct {
	AsOf      time.Time        `json:"as_of"`
	Total     int              `json:"total"`
	Truncated bool             `json:"truncated"`
	Models    []map[string]any `json:"models"`
}

func showcaseQueryPage(t *testing.T, f *managedNamesFixture, input string) showcaseQueryResponse {
	t.Helper()
	var page showcaseQueryResponse
	body := showcaseCall(t, f, http.MethodPost, "/query", input, http.StatusOK)
	require.NoError(t, json.Unmarshal([]byte(body), &page))
	require.NotZero(t, page.AsOf)
	return page
}

func requireShowcaseLibrary(t *testing.T, body string, library types.Library) {
	t.Helper()
	var snapshot types.ShowcaseShelf
	require.NoError(t, json.Unmarshal([]byte(body), &snapshot))
	require.Equal(t, types.ShowcaseNamedEntity{ID: library.ID, Name: library.Name}, snapshot.Library)
	require.Equal(t, []types.ShowcaseModel{}, snapshot.Models)
}
