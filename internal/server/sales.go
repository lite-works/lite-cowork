package server

import (
	"bytes"
	"database/sql"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math/big"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"lile/internal/workspace"
)

// ReportMetadata is optional so task records created before local reports remain compatible.
type ReportMetadata struct {
	Total          string `json:"total"`
	Rows           int    `json:"rows"`
	Kind           string `json:"kind"`
	SourcePath     string `json:"sourcePath"`
	OutputPath     string `json:"outputPath"`
	PreviousTaskID string `json:"previousTaskId,omitempty"`
}

type salesRequest struct {
	ID             string `json:"id"`
	Workspace      string `json:"workspace"`
	Path           string `json:"path"`
	PreviousTaskID string `json:"previousTaskId,omitempty"`
}

type saleRow struct{ id, amount string }

func (a *App) createSalesReport(req salesRequest) (Task, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	parsed, err := uuid.Parse(req.ID)
	if err != nil || parsed.String() != req.ID {
		return Task{}, errors.New("invalid request id")
	}
	if !workspace.Allowed(req.Path) || !strings.EqualFold(filepath.Ext(req.Path), ".csv") {
		return Task{}, errors.New("choose a project-relative CSV path")
	}
	meta := &ReportMetadata{Kind: "sales", SourcePath: req.Path, PreviousTaskID: req.PreviousTaskID}
	if old, e := a.task(req.ID); e == nil {
		if old.Workspace != req.Workspace || old.Report == nil || old.Report.Kind != "sales" || old.Report.SourcePath != req.Path || old.Report.PreviousTaskID != req.PreviousTaskID {
			return Task{}, errors.New("task id already used")
		}
		return old, nil
	} else if !errors.Is(e, sql.ErrNoRows) {
		return Task{}, e
	}
	root, err := a.root(req.Workspace)
	if err != nil {
		return Task{}, err
	}
	if req.PreviousTaskID != "" {
		previous, e := a.task(req.PreviousTaskID)
		if e != nil || previous.Workspace != req.Workspace || previous.Report == nil || previous.Report.Kind != "sales" || previous.Status != "applied" {
			return Task{}, errors.New("previous sales report is unavailable")
		}
	}
	a.files.Lock()
	defer a.files.Unlock()
	id := req.ID
	base, stage := a.folder(id, "base"), a.folder(id, "stage")
	if err = os.MkdirAll(filepath.Join(a.dir, "tasks"), 0700); err != nil {
		return Task{}, err
	}
	// Never reuse or clean up a pre-existing task directory.
	if err = os.Mkdir(filepath.Dir(base), 0700); err != nil {
		return Task{}, err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.RemoveAll(filepath.Dir(base))
		}
	}()
	if err = workspace.Snapshot(root, base); err != nil {
		return Task{}, err
	}
	source, err := workspace.Read(base, req.Path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return Task{}, fmt.Errorf("CSV file not found: %s", req.Path)
		}
		return Task{}, err
	}
	rows, total, err := parseSalesCSV(source)
	if err != nil {
		return Task{}, err
	}
	if err = workspace.Snapshot(base, stage); err != nil {
		return Task{}, err
	}
	meta.OutputPath, err = a.nextReportPath(root, stage, req.Workspace, req.Path)
	if err != nil {
		return Task{}, err
	}
	meta.Total, meta.Rows = total, len(rows)
	content := renderSalesReport(rows, total)
	if err = workspace.Add(stage, meta.OutputPath, content); err != nil {
		return Task{}, err
	}
	changes, err := workspace.Diff(base, stage)
	if err != nil {
		return Task{}, err
	}
	t := Task{
		ID: req.ID, Workspace: req.Workspace, Engine: "local", Prompt: "Offline sales report from " + req.Path,
		Created: time.Now().UTC(), Status: "done", Changes: changes, Report: meta,
	}
	if err = a.save(t); err != nil {
		return Task{}, err
	}
	cleanup = false
	return t, nil
}

func (a *App) nextReportPath(root, stage, workspaceID, source string) (string, error) {
	stem := strings.TrimSuffix(filepath.ToSlash(source), filepath.Ext(source)) + "-sales-report"
	reserved := map[string]bool{}
	allTasks, err := a.tasks()
	if err != nil {
		return "", err
	}
	for _, task := range allTasks {
		if task.Workspace == workspaceID && task.Report != nil && task.Report.Kind == "sales" {
			reserved[task.Report.OutputPath] = true
		}
	}
	for n := 1; n < 10000; n++ {
		candidate := stem + ".md"
		if n > 1 {
			candidate = stem + "-" + strconv.Itoa(n) + ".md"
		}
		if !workspace.Allowed(candidate) {
			return "", errors.New("unable to choose a safe report path")
		}
		if reserved[candidate] {
			continue
		}
		if _, err := workspace.Read(root, candidate); err == nil {
			continue
		} else if !errors.Is(err, fs.ErrNotExist) {
			return "", err
		}
		if _, err := workspace.Read(stage, candidate); err == nil {
			continue
		} else if !errors.Is(err, fs.ErrNotExist) {
			return "", err
		}
		return candidate, nil
	}
	return "", errors.New("unable to choose an unused report path")
}

func parseSalesCSV(data []byte) ([]saleRow, string, error) {
	if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return nil, "", errors.New("save the CSV as UTF-8 and try again")
	}
	data = bytes.TrimPrefix(data, []byte{0xef, 0xbb, 0xbf})
	r := csv.NewReader(bytes.NewReader(data))
	headers, err := r.Read()
	if err != nil {
		return nil, "", errors.New("CSV must contain id and amount columns")
	}
	idCol, amountCol := -1, -1
	for i, header := range headers {
		if header == "id" {
			if idCol >= 0 {
				return nil, "", errors.New("duplicate CSV column: id")
			}
			idCol = i
		}
		if header == "amount" {
			if amountCol >= 0 {
				return nil, "", errors.New("duplicate CSV column: amount")
			}
			amountCol = i
		}
	}
	if idCol < 0 || amountCol < 0 {
		return nil, "", errors.New("CSV must contain id and amount columns")
	}
	seen := map[string]bool{}
	rows := []saleRow{}
	total := decimal{coefficient: new(big.Int), scale: 0}
	for {
		record, e := r.Read()
		if e != nil {
			if errors.Is(e, io.EOF) {
				break
			}
			var parseErr *csv.ParseError
			if errors.As(e, &parseErr) {
				return nil, "", fmt.Errorf("invalid CSV near line %d: %w", parseErr.Line, parseErr.Err)
			}
			return nil, "", e
		}
		// csv.Reader enforces header width and tracks physical lines even for
		// quoted records with embedded line breaks.
		line, _ := r.FieldPos(idCol)
		id, amount := strings.TrimSpace(record[idCol]), strings.TrimSpace(record[amountCol])
		if id == "" {
			return nil, "", fmt.Errorf("missing id on CSV line %d", line)
		}
		if seen[id] {
			return nil, "", fmt.Errorf("duplicate id %q on CSV line %d", id, line)
		}
		seen[id] = true
		value, e := parseDecimal(amount)
		if e != nil {
			return nil, "", fmt.Errorf("invalid decimal amount on CSV line %d", line)
		}
		rows = append(rows, saleRow{id: id, amount: amount})
		total.add(value)
	}
	if len(rows) == 0 {
		return nil, "", errors.New("CSV contains no sales rows")
	}
	return rows, total.String(), nil
}

type decimal struct {
	coefficient *big.Int
	scale       int
}

func parseDecimal(raw string) (decimal, error) {
	if raw == "" || len(raw) > 4096 {
		return decimal{}, errors.New("invalid decimal")
	}
	i := 0
	negative := false
	if raw[i] == '+' || raw[i] == '-' {
		negative = raw[i] == '-'
		i++
	}
	start := i
	var digits strings.Builder
	frac := 0
	dot, any := false, false
	for i < len(raw) && raw[i] != 'e' && raw[i] != 'E' {
		c := raw[i]
		if c == '.' && !dot {
			dot = true
			i++
			continue
		}
		if c < '0' || c > '9' {
			return decimal{}, errors.New("invalid decimal")
		}
		any = true
		digits.WriteByte(c)
		if dot {
			frac++
		}
		i++
	}
	if !any || i == start {
		return decimal{}, errors.New("invalid decimal")
	}
	exp := 0
	if i < len(raw) {
		i++
		if i == len(raw) {
			return decimal{}, errors.New("invalid decimal")
		}
		v, err := strconv.Atoi(raw[i:])
		if err != nil || v < -4096 || v > 4096 {
			return decimal{}, errors.New("invalid decimal")
		}
		exp = v
	}
	scale := frac - exp
	coef, ok := new(big.Int).SetString(digits.String(), 10)
	if !ok {
		return decimal{}, errors.New("invalid decimal")
	}
	if negative {
		coef.Neg(coef)
	}
	if scale < 0 {
		coef.Mul(coef, new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(-scale)), nil))
		scale = 0
	}
	return decimal{coefficient: coef, scale: scale}, nil
}

func (d *decimal) add(other decimal) {
	if other.scale > d.scale {
		d.coefficient.Mul(d.coefficient, new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(other.scale-d.scale)), nil))
		d.scale = other.scale
	}
	if d.scale > other.scale {
		other.coefficient.Mul(other.coefficient, new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(d.scale-other.scale)), nil))
	}
	d.coefficient.Add(d.coefficient, other.coefficient)
}

func (d decimal) String() string {
	negative := d.coefficient.Sign() < 0
	digits := new(big.Int).Abs(d.coefficient).String()
	if d.scale > 0 {
		if len(digits) <= d.scale {
			digits = strings.Repeat("0", d.scale-len(digits)+1) + digits
		}
		digits = digits[:len(digits)-d.scale] + "." + digits[len(digits)-d.scale:]
	}
	if negative && d.coefficient.Sign() != 0 {
		return "-" + digits
	}
	return digits
}

// Keep untrusted identifiers literal in Markdown tables and HTML previews.
var salesCell = strings.NewReplacer(
	"&", "&amp;", "<", "&lt;", ">", "&gt;", "|", "&#124;", "\\", "&#92;",
	"[", "&#91;", "]", "&#93;", "`", "&#96;", "*", "&#42;", "_", "&#95;",
	"~", "&#126;", "\r", "&#13;", "\n", "&#10;",
)

func renderSalesReport(rows []saleRow, total string) []byte {
	var b strings.Builder
	b.WriteString("# Sales report\n\n## Source rows\n\n| Source ID | Amount |\n| --- | --- |\n")
	for _, row := range rows {
		fmt.Fprintf(&b, "| %s | %s |\n", salesCell.Replace(row.id), row.amount)
	}
	fmt.Fprintf(&b, "\n## Total\n\nExact decimal total: **%s**\n", total)
	return []byte(b.String())
}
