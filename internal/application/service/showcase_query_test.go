package service

import (
	"testing"

	"reliquary/internal/types"
)

func TestShowcaseRegionAcceptsKeyOrNameAndRejectsUnknown(t *testing.T) {
	regions := []types.ShowcaseRegion{{Key: "ul", Name: "UL"}, {Key: "iec_europe", Name: "IEC-欧洲"}}
	for _, value := range []string{"ul", "UL", " Ul ", "iec_europe", "IEC-欧洲"} {
		region, err := showcaseRegion(regions, value)
		if err != nil || (region.Key != "ul" && region.Key != "iec_europe") {
			t.Fatalf("showcaseRegion(%q) = %+v, %v", value, region, err)
		}
	}
	if _, err := showcaseRegion(regions, "europe"); err == nil {
		t.Fatal("unknown region must be rejected")
	}
}
