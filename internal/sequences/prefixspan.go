package sequences

import (
	"context"
	"sort"
)

// Mine discovers frequent subsequences using PrefixSpan (simplified, correct version).
// Input: per-session item sequences, min support threshold, min pattern length, max pattern length.
// maxLen (default 6) is MANDATORY to prevent combinatorial explosion in repetitive sessions.
// Output: patterns sorted by support (DESC) then lexicographic order.
func Mine(sequences []Sequence, minSupport, minLen, maxLen int) []Pattern {
	patterns, _ := MineContext(context.Background(), sequences, minSupport, minLen, maxLen)
	return patterns
}

// MineContext is Mine with cancellation. A canceled run discards partial results.
func MineContext(ctx context.Context, sequences []Sequence, minSupport, minLen, maxLen int) ([]Pattern, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if minSupport < 1 || minLen < 1 || maxLen < minLen || minSupport > len(sequences) {
		return nil, nil
	}

	var patterns []Pattern

	// Single-item frequency pass
	freq := sequenceFrequencies(ctx, sequences)

	// Collect frequent 1-patterns
	var onePatterns []Pattern
	for item, count := range freq {
		if count >= minSupport {
			onePatterns = append(onePatterns, Pattern{
				Items:   []string{item},
				Support: count,
			})
		}
	}

	// Add 1-patterns if they meet minLen
	if minLen == 1 {
		patterns = append(patterns, onePatterns...)
	}

	// Recursively extend each 1-pattern (stop if maxLen reached)
	for _, base := range onePatterns {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if len(base.Items) < maxLen {
			extended := mineExtensions(ctx, projectAll(ctx, sequences, base.Items), base, minSupport, minLen, maxLen)
			patterns = append(patterns, extended...)
		}
	}

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	// Sort: support DESC, then lexicographic
	sort.Slice(patterns, func(i, j int) bool {
		if patterns[i].Support != patterns[j].Support {
			return patterns[i].Support > patterns[j].Support
		}
		return lexicographic(patterns[i].Items) < lexicographic(patterns[j].Items)
	})

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return patterns, nil
}

// mineExtensions finds longer patterns by extending a base pattern.
// Stops recursing when len(extended) >= maxLen to prevent combinatorial explosion.
//
// projected MUST already be the database positioned after base — that is the whole
// point of PrefixSpan. Recursing on the full database instead re-scans and re-projects
// every session at every depth, which is why `--all-projects` used to hang: 305
// sessions and 36,956 events were re-projected once per node of the search tree.
// Incremental projection is equivalent because project() completes a pattern greedily
// left-to-right, so projecting by [a,b] equals projecting by [a] and then by [b].
func mineExtensions(ctx context.Context, projected []Sequence, base Pattern, minSupport, minLen, maxLen int) []Pattern {
	if len(projected) == 0 {
		return nil
	}

	// Recursive case: mine extensions from projected database
	// Step 1: Find frequent single items in the projected database
	freq := sequenceFrequencies(ctx, projected)

	var patterns []Pattern
	for item, count := range freq {
		if ctx.Err() != nil {
			return nil
		}
		if count >= minSupport {
			extended := append([]string(nil), base.Items...)
			extended = append(extended, item)

			// Yield this pattern if it meets minLen
			if len(extended) >= minLen {
				patterns = append(patterns, Pattern{
					Items:   extended,
					Support: count,
				})
			}

			// Recursively extend further (stop if maxLen reached), projecting the
			// CURRENT database by the single new item rather than re-deriving the
			// whole prefix from the original sequences.
			if len(extended) < maxLen {
				subExtended := mineExtensions(ctx, projectAll(ctx, projected, []string{item}), Pattern{Items: extended}, minSupport, minLen, maxLen)
				patterns = append(patterns, subExtended...)
			}
		}
	}

	return patterns
}

// sequenceFrequencies counts each item once per sequence in the supplied database.
// The caller supplies either the initial corpus or the current projected suffixes.
func sequenceFrequencies(ctx context.Context, db []Sequence) map[string]int {
	freq := make(map[string]int)
	for _, seq := range db {
		if ctx.Err() != nil {
			return nil
		}
		seen := make(map[string]bool)
		for _, item := range seq.Items {
			if !seen[item] {
				freq[item]++
				seen[item] = true
			}
		}
	}
	return freq
}

// project extracts the suffix of a sequence after the first completion of the base pattern.
// PrefixSpan uses earliest-completion (greedy left-to-right) semantics: find the pattern
// via first-match, then take the suffix after that position. This maximizes the projected
// database size, ensuring no frequent extension is missed by an early completion choice.
// Used to build the projected database for PrefixSpan recursion.
func project(seq Sequence, pattern []string) []string {
	// Find the position where the pattern first completes in seq.Items
	// Greedy left-to-right: scan left to right, match greedily, stop at first completion
	var pos int
	matched := 0
	for i := 0; i < len(seq.Items) && matched < len(pattern); i++ {
		if seq.Items[i] == pattern[matched] {
			matched++
			pos = i
		}
	}

	// If pattern not fully matched, projected database is empty
	if matched < len(pattern) {
		return nil
	}

	// Return suffix after pos (earliest completion)
	if pos+1 < len(seq.Items) {
		return seq.Items[pos+1:]
	}
	return nil
}

// lexicographic returns a string for sorting patterns lexicographically
func lexicographic(items []string) string {
	var buf []byte
	for i, item := range items {
		if i > 0 {
			buf = append(buf, ' ')
		}
		buf = append(buf, []byte(item)...)
	}
	return string(buf)
}

// projectAll projects every sequence in db by pattern, dropping the ones where the
// pattern does not complete or leaves no suffix.
func projectAll(ctx context.Context, db []Sequence, pattern []string) []Sequence {
	var out []Sequence
	for _, seq := range db {
		if ctx.Err() != nil {
			return nil
		}
		if proj := project(seq, pattern); len(proj) > 0 {
			out = append(out, Sequence{SessionID: seq.SessionID, Items: proj})
		}
	}
	return out
}
