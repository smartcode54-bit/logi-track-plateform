package etl

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// row is one INSERT built from legacy columns. Identifiers come only from the mappers (constants), never from
// document data; values are always bind parameters.
type row struct {
	table string
	cols  []string
	vals  []any
}

func newRow(table string) *row { return &row{table: table} }

// set adds a column (nil or a typed nil pointer is SQL NULL).
func (r *row) set(col string, v any) *row {
	if i := slices.Index(r.cols, col); i >= 0 {
		r.vals[i] = v
		return r
	}
	r.cols = append(r.cols, col)
	r.vals = append(r.vals, v)
	return r
}

// unset drops columns from the row, so an update leaves them as they are (and an insert gives them their default).
func (r *row) unset(cols ...string) *row {
	for _, col := range cols {
		if i := slices.Index(r.cols, col); i >= 0 {
			r.cols = slices.Delete(r.cols, i, i+1)
			r.vals = slices.Delete(r.vals, i, i+1)
		}
	}
	return r
}

// setPresent adds a column only when v is not nil, so a NOT NULL column with a default keeps it (insert) or its
// current value (update) when the legacy document has no value.
func (r *row) setPresent(col string, v any) *row {
	if isNil(v) {
		return r
	}
	return r.set(col, v)
}

func isNil(v any) bool {
	if v == nil {
		return true
	}
	rv := reflect.ValueOf(v)
	return rv.Kind() == reflect.Pointer && rv.IsNil()
}

func (r *row) insertSQL() string {
	ph := make([]string, len(r.cols))
	idents := make([]string, len(r.cols))
	for i, c := range r.cols {
		ph[i] = "$" + strconv.Itoa(i+1)
		idents[i] = pgx.Identifier{c}.Sanitize()
	}
	return "INSERT INTO " + pgx.Identifier{r.table}.Sanitize() + " (" + strings.Join(idents, ", ") + ") VALUES (" + strings.Join(ph, ", ") + ")"
}

// legacyConflict is the conflict target of every table keyed by legacy_doc_id (partial UNIQUE).
const legacyConflict = "(legacy_doc_id) WHERE legacy_doc_id IS NOT NULL"

// upsert inserts the row or updates the existing one on conflict, and returns its id. keyCols are the conflict
// columns (left unchanged on update).
func upsert(ctx context.Context, tx pgx.Tx, r *row, conflict string, keyCols ...string) (uuid.UUID, error) {
	var sets []string
	for _, c := range r.cols {
		if slices.Contains(keyCols, c) {
			continue
		}
		q := pgx.Identifier{c}.Sanitize()
		sets = append(sets, q+" = EXCLUDED."+q)
	}
	sql := r.insertSQL() + " ON CONFLICT " + conflict
	if len(sets) == 0 {
		sql += " DO NOTHING"
	} else {
		sql += " DO UPDATE SET " + strings.Join(sets, ", ")
	}
	sql += " RETURNING id"
	var id uuid.UUID
	if err := tx.QueryRow(ctx, sql, r.vals...).Scan(&id); err != nil {
		return uuid.Nil, fmt.Errorf("etl: upsert %s: %w", r.table, err)
	}
	return id, nil
}

// rowID is the id of the row behind this document: the existing row's, or a new uuidv7 (time-ordered like the
// column default) so files can be registered with their owner before the single INSERT that references them; an
// UPDATE would let trg_set_updated_at replace the legacy updated_at.
func (c *docCtx) rowID(table string) (uuid.UUID, error) {
	var id uuid.UUID
	err := c.tx.QueryRow(c.ctx, `SELECT id FROM `+pgx.Identifier{table}.Sanitize()+` WHERE legacy_doc_id = $1`, c.doc.ID).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		// A document the Go write-back created carries a minted uuidv7 as its id (R25, main spec §13.8, T31): the row
		// takes it as its id too, so the id the write-back answered (and queued its notify event with) is the row's.
		if minted, ok := mintedID(c.doc.ID); ok {
			var taken bool
			if err := c.tx.QueryRow(c.ctx, `SELECT EXISTS (SELECT 1 FROM `+pgx.Identifier{table}.Sanitize()+` WHERE id = $1)`,
				minted).Scan(&taken); err != nil {
				return uuid.Nil, fmt.Errorf("etl: %s: %w", c.doc.Path, err)
			}
			if !taken {
				return minted, nil
			}
		}
		return uuid.NewV7()
	}
	if err != nil {
		return uuid.Nil, fmt.Errorf("etl: %s: %w", c.doc.Path, err)
	}
	return id, nil
}

// mintedID reads a document id the write-back minted: a canonical lower-case uuidv7 (Firestore auto ids are 20
// alphanumerics and trip ids are trip numbers, so neither reads as one).
func mintedID(docID string) (uuid.UUID, bool) {
	id, err := uuid.Parse(docID)
	if err != nil || id.Version() != 7 || id.String() != docID {
		return uuid.Nil, false
	}
	return id, true
}

// upsertLegacy upserts by legacy_doc_id; id (from rowID) is kept on update.
func upsertLegacy(c *docCtx, r *row) (uuid.UUID, error) {
	r.set("legacy_doc_id", c.doc.ID)
	id, err := upsert(c.ctx, c.tx, r, legacyConflict, "legacy_doc_id", "id")
	if err != nil {
		return uuid.Nil, fmt.Errorf("%s: %w", c.doc.Path, err)
	}
	return id, nil
}

// insert writes a row without conflict handling.
func insert(ctx context.Context, tx pgx.Tx, r *row) error {
	if _, err := tx.Exec(ctx, r.insertSQL(), r.vals...); err != nil {
		return fmt.Errorf("etl: insert %s: %w", r.table, err)
	}
	return nil
}

// keepColumns drops from r the columns of cols its table does not have and returns the ones it has. The P1 load runs on
// the P0 schema (migrations 1-9 and 11, cmd/etl); a mapping of a column a later migration adds (0030's band-step
// pricing, ADR 0032) writes it only once that migration is applied, and the next load of the document fills it.
// shortcut: the answer is cached per Engine, so a migration applied under a running mirror is seen after its restart
// (every deploy restarts it).
func (c *docCtx) keepColumns(r *row, cols ...string) ([]string, error) {
	var kept []string
	for _, col := range cols {
		key := r.table + "." + col
		has, ok := c.e.columns.Load(key)
		if !ok {
			var exists bool
			if err := c.tx.QueryRow(c.ctx, `SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = $2
				AND NOT attisdropped)`, r.table, col).Scan(&exists); err != nil {
				return nil, fmt.Errorf("etl: %s: column %s: %w", c.doc.Path, key, err)
			}
			c.e.columns.Store(key, exists)
			has = exists
		}
		if has.(bool) {
			kept = append(kept, col)
		} else {
			r.unset(col)
		}
	}
	return kept, nil
}

// columnOr is col when table has it, else fallback (an SQL literal of the same type): the readers of a column a later
// migration adds (0030, ADR 0032) on a database still at the P0 schema.
func columnOr(ctx context.Context, tx pgx.Tx, table, col, fallback string) (string, error) {
	var exists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = $2
		AND NOT attisdropped)`, table, col).Scan(&exists); err != nil {
		return "", fmt.Errorf("etl: column %s.%s: %w", table, col, err)
	}
	if exists {
		return col, nil
	}
	return fallback, nil
}
