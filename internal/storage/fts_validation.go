package storage

import (
	"context"
	"database/sql"
	"fmt"
)

// FTSMembershipError identifies a failure checking a derived FTS index,
// independently of whether the canonical rows can be used for recovery.
type FTSMembershipError struct {
	index string
	err   error
}

func (e *FTSMembershipError) Error() string {
	return fmt.Sprintf("%s FTS membership: %v", e.index, e.err)
}

func (e *FTSMembershipError) Unwrap() error { return e.err }

// validateFTSMembership checks the rowids maintained by FTS5 on insert/delete.
// Reading the virtual tables without MATCH would instead scan their external
// content (including rows routed to the other index). The one-column docsize
// records distinguish zero-token entries (x'00') from posting-bearing entries.
func (d *Database) validateFTSMembership(ctx context.Context) error {
	tx, err := d.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin FTS membership validation: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	for _, index := range []ftsMembershipIndex{
		{"messages_fts", "porter unicode61", "si.content_type IN ('text','code','reasoning')",
			"CASE WHEN octet_length(si.text)=0 THEN 0 WHEN si.text GLOB '*[A-Za-z0-9]*' THEN 1 END"},
		{"tool_fts", "trigram", "si.content_type = 'tool'",
			"CASE WHEN octet_length(si.text)<3 THEN 0 WHEN length(substr(si.text,1,3))=3 THEN 1 END"},
	} {
		if err := index.validate(ctx, tx); err != nil {
			return &FTSMembershipError{index: index.name, err: err}
		}
	}
	return nil
}

type ftsMembershipIndex struct {
	name, tokenizer, eligible, tokenEvidence string
}

func (index ftsMembershipIndex) validate(ctx context.Context, tx *sql.Tx) error {
	// Walk the compact docsize table and look up content by primary key. An
	// out-of-route zero-token entry is harmless: it has no searchable postings.
	var unexpected int
	var first int64
	query := fmt.Sprintf(`SELECT COUNT(*), COALESCE(MIN(ds.id),0)
		FROM main.%s_docsize ds LEFT JOIN main.search_items si ON si.id=ds.id
		WHERE ds.sz<>x'00' AND (si.id IS NULL OR NOT (%s))`, index.name, index.eligible)
	if err := tx.QueryRowContext(ctx, query).Scan(&unexpected, &first); err != nil {
		return err
	}
	if unexpected != 0 {
		return membershipDifference(unexpected, first, "unexpected (wrong routing or orphan postings)")
	}

	// Return only disagreements and ambiguous text to Go. The cheap SQL
	// evidence is sufficient, not necessary (e.g. unicode61 can index prose
	// with no ASCII letters). SQLite's tokenizer decides the NULL cases.
	query = fmt.Sprintf(`WITH evidence AS (
		SELECT si.id, COALESCE(ds.sz<>x'00',0) AS actual,
			%s AS expected, si.text
		FROM main.search_items si LEFT JOIN main.%s_docsize ds ON ds.id=si.id
		WHERE %s
	)
	SELECT id, actual, expected, CASE WHEN expected IS NULL THEN text END
	FROM evidence WHERE expected IS NULL OR expected<>actual
	ORDER BY id`, index.tokenEvidence, index.name, index.eligible)
	rows, err := tx.QueryContext(ctx, query)
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()

	var probeReady bool
	var missing int
	var firstMissing int64
	for rows.Next() {
		var id int64
		var actual bool
		var expected sql.NullBool
		var text sql.NullString
		if err := rows.Scan(&id, &actual, &expected, &text); err != nil {
			return err
		}
		if !expected.Valid {
			if !probeReady {
				// One scratch document at a time, using the actual SQLite
				// tokenizer (including its Unicode rules). No corpus rebuild
				// or instance scan. All TEMP state is rolled back on return.
				if _, err := tx.ExecContext(ctx, fmt.Sprintf(`CREATE VIRTUAL TABLE temp.validate_%s USING fts5(text, content='', detail=none, tokenize='%s')`, index.name, index.tokenizer)); err != nil {
					return err
				}
				probeReady = true
			}
			expected.Bool, err = index.probe(ctx, tx, text.String)
			if err != nil {
				return err
			}
		}
		switch {
		case expected.Bool && !actual:
			if missing == 0 {
				firstMissing = id
			}
			missing++
		case !expected.Bool && actual:
			if unexpected == 0 {
				first = id
			}
			unexpected++
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if missing != 0 {
		return membershipDifference(missing, firstMissing, "missing")
	}
	if unexpected != 0 {
		return membershipDifference(unexpected, first, "unexpected (tokenless content has postings)")
	}
	return index.checkTotals(ctx, tx)
}

// SQLite FTS5's documented averages record (_data row 1) stores the row
// count followed by the total token count for each column. Cross-check it
// against docsize, e.g. a malformed FTS5 delete supplying only part of the
// original text can remove the docsize entry without removing all postings.
// See https://sqlite.org/fts5.html#the_fts_index_averages_record.
func (index ftsMembershipIndex) checkTotals(ctx context.Context, tx *sql.Tx) error {
	var totals []byte
	if err := tx.QueryRowContext(ctx, "SELECT block FROM main."+index.name+"_data WHERE id=1").Scan(&totals); err != nil {
		return err
	}
	var documents, tokens uint64
	if len(totals) != 0 { // A newly created FTS5 index has an empty averages record.
		var n, m int
		documents, n = ftsVarint(totals)
		tokens, m = ftsVarint(totals[n:])
		if n == 0 || m == 0 || n+m != len(totals) {
			return fmt.Errorf("invalid FTS5 averages record; run backscroll rebuild")
		}
	}

	rows, err := tx.QueryContext(ctx, "SELECT sz FROM main."+index.name+"_docsize")
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()
	var sizes, sizeTokens uint64
	var size sql.RawBytes
	for rows.Next() {
		if err := rows.Scan(&size); err != nil {
			return err
		}
		count, n := ftsVarint(size)
		if n == 0 || n != len(size) {
			return fmt.Errorf("invalid FTS5 docsize record; run backscroll rebuild")
		}
		sizes++
		sizeTokens += count
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if sizes != documents || sizeTokens != tokens {
		return fmt.Errorf("document/token totals disagree with docsize (possible missing or orphan postings); run backscroll rebuild")
	}
	return nil
}

// ftsVarint decodes the big-endian SQLite varint, whose ninth byte, if
// present, contributes all eight bits rather than seven.
func ftsVarint(data []byte) (uint64, int) {
	var value uint64
	for i, b := range data {
		if i == 8 {
			return value<<8 | uint64(b), i + 1
		}
		value = value<<7 | uint64(b&0x7f)
		if b&0x80 == 0 {
			return value, i + 1
		}
	}
	return 0, 0
}

func (index ftsMembershipIndex) probe(ctx context.Context, tx *sql.Tx, text string) (bool, error) {
	table := "validate_" + index.name
	if _, err := tx.ExecContext(ctx, fmt.Sprintf("INSERT INTO temp.%s(rowid,text) VALUES(1,?)", table), text); err != nil {
		return false, err
	}
	var hasTokens bool
	if err := tx.QueryRowContext(ctx, fmt.Sprintf("SELECT sz<>x'00' FROM temp.%s_docsize WHERE id=1", table)).Scan(&hasTokens); err != nil {
		return false, err
	}
	_, err := tx.ExecContext(ctx, fmt.Sprintf("INSERT INTO temp.%s(%s) VALUES('delete-all')", table, table))
	return hasTokens, err
}

func membershipDifference(count int, first int64, label string) error {
	return fmt.Errorf("%d %s documents (first search_items rowid=%d); run backscroll rebuild to restore selective routing", count, label, first)
}
