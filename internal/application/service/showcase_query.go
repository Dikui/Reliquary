package service

import (
	"context"
	"slices"
	"strconv"
	"strings"

	"github.com/lib/pq"
	apperrors "reliquary/internal/errors"
	"reliquary/internal/types"
)

func (s *EntityService) ShowcaseOverview(ctx context.Context, selector string) (*types.ShowcaseOverview, error) {
	shelf, err := s.ShowcaseShelf(ctx, selector)
	if err != nil {
		return nil, err
	}
	counts := make(map[string]int, len(shelf.ProductLines))
	for _, model := range shelf.Models {
		counts[model.ProductLine.ID]++
	}
	result := &types.ShowcaseOverview{
		Library: shelf.Library, AsOf: shelf.AsOf, Regions: shelf.Regions, ModelTotal: len(shelf.Models),
		ProductLines: make([]types.ShowcaseProductLine, 0, len(shelf.ProductLines)),
	}
	for _, line := range shelf.ProductLines {
		result.ProductLines = append(result.ProductLines, types.ShowcaseProductLine{
			ShowcaseNamedEntity: line, ModelCount: counts[line.ID],
		})
	}
	return result, nil
}

func (s *EntityService) ShowcaseFind(ctx context.Context, selector, search string, limit int) (*types.ShowcaseFindResult, error) {
	if limit == 0 {
		limit = 20
	}
	if limit < 1 || limit > 50 {
		return nil, apperrors.NewBadRequestError("limit must be 1-50")
	}
	var result *types.ShowcaseFindResult
	err := s.readShowcaseShelf(ctx, selector, func(reader *EntityService, shelf *types.ShowcaseShelf) error {
		query, err := shelfFindMatches(reader.db.WithContext(ctx).Model(&types.Entity{}), search)
		if err != nil {
			return err
		}
		ids := make(pq.StringArray, 0, len(shelf.Models)+len(shelf.ProductLines))
		for _, line := range shelf.ProductLines {
			ids = append(ids, line.ID)
		}
		for _, model := range shelf.Models {
			ids = append(ids, model.ID)
		}
		result = &types.ShowcaseFindResult{AsOf: shelf.AsOf, Items: []types.ShowcaseFindItem{}}
		// Apply snapshot membership before the limit, including the extra row used to detect truncation.
		if err := query.Where("entities.id = ANY(?)", ids).
			Select("entities.id, entities.canonical_name AS name, entities.kind").
			Order("entities.canonical_name,entities.kind,entities.id").Limit(limit + 1).Find(&result.Items).Error; err != nil {
			return err
		}
		result.Truncated = len(result.Items) > limit
		if result.Truncated {
			result.Items = result.Items[:limit]
		}
		return nil
	})
	return result, err
}

func (s *EntityService) ShowcaseQuery(ctx context.Context, selector string, input types.ShowcaseQueryRequest) (*types.ShowcaseQueryResult, error) {
	limit, err := shelfPage(input.Limit, input.Offset)
	if err != nil {
		return nil, err
	}
	for _, filter := range input.SaleStatuses {
		if filter.NoRecord && (filter.Status != "" || filter.PlannedEOM != nil) {
			return nil, apperrors.NewBadRequestError("no_record cannot be combined with status or planned_eom")
		}
	}
	shelf, err := s.ShowcaseShelf(ctx, selector)
	if err != nil {
		return nil, err
	}
	// Callers may pass a region key or its display name; unknown regions fail loudly instead of matching nothing.
	input.SaleStatuses = slices.Clone(input.SaleStatuses)
	for i, filter := range input.SaleStatuses {
		if filter.Region == "" {
			continue
		}
		region, err := showcaseRegion(shelf.Regions, filter.Region)
		if err != nil {
			return nil, err
		}
		input.SaleStatuses[i].Region = region.Key
	}
	result := &types.ShowcaseQueryResult{AsOf: shelf.AsOf, Models: make([]types.ShowcaseModelSummary, 0, limit)}
	var certRegionName string
	if cert := input.Certification; cert != nil && cert.Region != nil && *cert.Region != "" {
		region, err := showcaseRegion(shelf.Regions, *cert.Region)
		if err != nil {
			return nil, err
		}
		certRegionName = region.Name
	}
	for _, model := range shelf.Models {
		if !showcaseModelMatches(model, input, certRegionName) {
			continue
		}
		gapCount := 0
		for _, item := range model.Checklist {
			if item.Gap {
				gapCount++
			}
		}
		if input.DocumentGaps && gapCount == 0 {
			continue
		}
		result.Total++
		if result.Total > input.Offset && len(result.Models) < limit {
			model.Checklist = nil
			result.Models = append(result.Models, types.ShowcaseModelSummary{ShowcaseModel: model, ChecklistGapCount: gapCount})
		}
	}
	result.Truncated = len(result.Models) < result.Total
	return result, nil
}

func showcaseModelMatches(model types.ShowcaseModel, input types.ShowcaseQueryRequest, certRegionName string) bool {
	if input.ProductLineID != "" && model.ProductLine.ID != input.ProductLineID {
		return false
	}
	for _, filter := range input.SaleStatuses {
		if !showcaseSaleMatches(model.SaleStatuses, filter) {
			return false
		}
	}
	if filter := input.Certification; filter != nil {
		return slices.ContainsFunc(model.Certifications, func(cert types.ShowcaseCertification) bool {
			return (filter.Standard == "" || cert.StandardName == filter.Standard) &&
				(filter.Region == nil || cert.RegionName == certRegionName) &&
				(filter.Status == "" || cert.Status == filter.Status)
		})
	}
	return true
}

func showcaseSaleMatches(statuses []types.ShowcaseSaleStatus, filter types.ShelfStatusFilter) bool {
	for _, sale := range statuses {
		if filter.Region != "" && sale.Region != filter.Region {
			continue
		}
		if filter.NoRecord {
			return false
		}
		if (filter.Status == "" || sale.Status == filter.Status) &&
			(filter.PlannedEOM == nil || sale.PlannedEOM == *filter.PlannedEOM) {
			return true
		}
	}
	return filter.NoRecord
}

func (s *EntityService) ShowcaseModel(ctx context.Context, selector, id string) (*types.ShowcaseModelDetail, error) {
	shelf, err := s.ShowcaseShelf(ctx, selector)
	if err != nil {
		return nil, err
	}
	for _, model := range shelf.Models {
		if model.ID == id {
			return &types.ShowcaseModelDetail{AsOf: shelf.AsOf, Model: model}, nil
		}
	}
	return nil, apperrors.NewNotFoundError("showcase model not found")
}

// showcaseRegion resolves a region by key or display name, ignoring case and surrounding spaces.
func showcaseRegion(regions []types.ShowcaseRegion, value string) (types.ShowcaseRegion, error) {
	want := strings.TrimSpace(value)
	for _, region := range regions {
		if strings.EqualFold(region.Key, want) || strings.EqualFold(region.Name, want) {
			return region, nil
		}
	}
	keys := make([]string, 0, len(regions))
	for _, region := range regions {
		keys = append(keys, region.Key+"("+region.Name+")")
	}
	return types.ShowcaseRegion{}, apperrors.NewBadRequestError("unknown region " + strconv.Quote(want) + "; use one of: " + strings.Join(keys, ", "))
}
