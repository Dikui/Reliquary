package types

import (
	"encoding/json"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// Task 02: changes to the public shelf contract require reviewing the agent projection.
func TestShowcaseAgentFieldAllowlist(t *testing.T) {
	data, err := os.ReadFile("../../agents/showcase/showcase-fields.json")
	if err != nil {
		t.Fatal(err)
	}
	var allowlist map[string][]string
	if err := json.Unmarshal(data, &allowlist); err != nil {
		t.Fatal(err)
	}
	checked := make(map[string]bool)
	var visit func(reflect.Type)
	visit = func(typ reflect.Type) {
		if typ.Kind() == reflect.Slice || typ.Kind() == reflect.Pointer {
			typ = typ.Elem()
		}
		if typ.Kind() != reflect.Struct || typ.PkgPath() != reflect.TypeFor[ShowcaseShelf]().PkgPath() || checked[typ.Name()] {
			return
		}
		checked[typ.Name()] = true
		var tags []string
		for field := range typ.Fields() {
			if tag := strings.Split(field.Tag.Get("json"), ",")[0]; tag != "" && tag != "-" {
				tags = append(tags, tag)
				visit(field.Type)
			}
		}
		allowed, ok := allowlist[typ.Name()]
		slices.Sort(tags)
		slices.Sort(allowed)
		if !ok || !slices.Equal(tags, allowed) {
			t.Errorf("%s: JSON tags %v, allowlist %v", typ.Name(), tags, allowed)
		}
	}
	visit(reflect.TypeFor[ShowcaseShelf]())
	for name := range allowlist {
		if !checked[name] {
			t.Errorf("unexpected type in allowlist: %s", name)
		}
	}
}
