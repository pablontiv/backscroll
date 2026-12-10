package services

import (
	"context"
	"fmt"
	"strings"

	"github.com/pablontiv/backscroll/internal/sequences"
	"github.com/pablontiv/backscroll/internal/storage"
)

// List returns the requested page of indexed sessions.
func (s QueryService) List(ctx context.Context, opts storage.ListOptions) ([]storage.SessionEntry, error) {
	return s.DB.ListItemsV2Context(ctx, opts)
}

// Commands returns the command census page for the given scope.
func (s QueryService) Commands(ctx context.Context, opts storage.AggregateOptions) ([]storage.CommandPattern, error) {
	return s.DB.AggregateCommandsContext(ctx, opts)
}

// Failures returns the failure page and its unpaginated census.
func (s QueryService) Failures(ctx context.Context, opts storage.AggregateOptions) ([]storage.FailurePattern, storage.FailureCensus, error) {
	return s.DB.FailureReportContext(ctx, opts)
}

// Templates returns eligible templates before pagination.
func (s QueryService) Templates(ctx context.Context, opts storage.TemplateQueryOpts) ([]storage.TemplateRow, error) {
	return s.DB.AggregateTemplatesContext(ctx, opts)
}

// Corrections returns the requested page of eligible correction candidates.
func (s QueryService) Corrections(ctx context.Context, opts storage.CorrectionAggOpts) ([]storage.CorrectionCandidate, error) {
	return s.DB.AggregateCorrectionsContext(ctx, opts)
}

// Sequences mines the complete eligible corpus, then paginates mined patterns.
func (s QueryService) Sequences(ctx context.Context, opts storage.LoadSequencesOpts, minSupport, minLength, maxLength, limit, offset int) ([]sequences.Pattern, int, error) {
	if minSupport == 0 {
		minSupport = 3
	}
	if minLength == 0 {
		minLength = 2
	}
	if maxLength == 0 {
		maxLength = 6
	}
	seqs, err := s.DB.LoadToolSequencesContext(ctx, opts)
	if err != nil {
		return nil, 0, fmt.Errorf("load sequences: %w", err)
	}
	patterns, err := sequences.MineContext(ctx, seqs, minSupport, minLength, maxLength)
	if err != nil {
		return nil, 0, err
	}
	return PatternPage(patterns, limit, offset), len(seqs), nil
}

// PatternPage applies a nonnegative offset and limit (zero means unlimited).
func PatternPage[T any](patterns []T, limit, offset int) []T {
	page := patterns[min(offset, len(patterns)):]
	if limit > 0 && limit < len(page) {
		page = page[:limit]
	}
	return page
}

// SequencePattern is the structured representation of a mined pattern.
type SequencePattern struct {
	Pattern string `json:"pattern"`
	Support int    `json:"support"`
	Share   string `json:"share"`
}

// FormatSequencePatterns formats a page using the size of the eligible corpus.
func FormatSequencePatterns(patterns []sequences.Pattern, totalSessions int) []SequencePattern {
	rows := make([]SequencePattern, 0, len(patterns))
	for _, p := range patterns {
		share := float64(p.Support) * 100.0 / float64(totalSessions)
		rows = append(rows, SequencePattern{
			Pattern: strings.Join(p.Items, " → "), Support: p.Support, Share: fmt.Sprintf("%.1f%%", share),
		})
	}
	return rows
}
