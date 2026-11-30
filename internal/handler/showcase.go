package handler

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"
	"reliquary/internal/application/service"
	apperrors "reliquary/internal/errors"
	"reliquary/internal/types"
)

func (h *EntityHandler) ShowcaseShelf(selector string) gin.HandlerFunc {
	return func(c *gin.Context) {
		result, err := h.service.ShowcaseShelf(c.Request.Context(), selector)
		writeShowcaseResult(c, result, err)
	}
}

func (h *EntityHandler) ShowcaseOverview(selector string) gin.HandlerFunc {
	return func(c *gin.Context) {
		result, err := h.service.ShowcaseOverview(c.Request.Context(), selector)
		writeShowcaseResult(c, result, err)
	}
}

func (h *EntityHandler) ShowcaseFind(selector string) gin.HandlerFunc {
	return func(c *gin.Context) {
		limit, err := strconv.Atoi(c.DefaultQuery("limit", "0"))
		if err != nil {
			c.Error(apperrors.NewBadRequestError("limit must be 1-50"))
			return
		}
		result, err := h.service.ShowcaseFind(c.Request.Context(), selector, c.Query("q"), limit)
		writeShowcaseResult(c, result, err)
	}
}

func (h *EntityHandler) ShowcaseQuery(selector string) gin.HandlerFunc {
	return func(c *gin.Context) {
		var input *types.ShowcaseQueryRequest
		if err := decodeLibraryRequest(c, &input); err != nil {
			c.Error(err)
			return
		}
		if input == nil {
			c.Error(apperrors.NewBadRequestError("request requires one JSON object"))
			return
		}
		result, err := h.service.ShowcaseQuery(c.Request.Context(), selector, *input)
		writeShowcaseResult(c, result, err)
	}
}

func (h *EntityHandler) ShowcaseModel(selector string) gin.HandlerFunc {
	return func(c *gin.Context) {
		result, err := h.service.ShowcaseModel(c.Request.Context(), selector, c.Param("id"))
		writeShowcaseResult(c, result, err)
	}
}

func writeShowcaseResult(c *gin.Context, result any, err error) {
	switch {
	case errors.Is(err, service.ErrShowcaseLibraryNotFound):
		c.JSON(http.StatusNotFound, gin.H{"error": service.ErrShowcaseLibraryNotFound.Error()})
	case errors.Is(err, service.ErrShowcaseLibraryAmbiguous):
		c.JSON(http.StatusConflict, gin.H{"error": service.ErrShowcaseLibraryAmbiguous.Error()})
	case err != nil:
		c.Error(err)
	default:
		c.JSON(http.StatusOK, result)
	}
}
