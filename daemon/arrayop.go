package main

import (
	"os"
	"strconv"
	"strings"
)

// ArrayOperation is Unraid's own array resync state (parity
// check/sync, data rebuild/clear, read check). It explains the
// otherwise-unattributed read load across every array disk:
// fanotify sees no files because the md driver is reading raw
// sectors. Source is emhttp's var.ini, falling back to
// /proc/mdstat (same key=value fields on Unraid).
type ArrayOperation struct {
	Action      string  `json:"action"` // raw mdResyncAction, e.g. "check P"
	Label       string  `json:"label"`  // "Parity check", "Data rebuild", ...
	State       string  `json:"state"`  // running | paused
	Correcting  bool    `json:"correcting,omitempty"`
	Percent     float64 `json:"percent"`
	PositionKiB uint64  `json:"position_kib"`
	SizeKiB     uint64  `json:"size_kib"`
	Errors      uint64  `json:"errors,omitempty"`
}

func parseArrayOperation(fields map[string]string) *ArrayOperation {
	pos, _ := strconv.ParseUint(fields["mdResyncPos"], 10, 64)
	size, _ := strconv.ParseUint(fields["mdResyncSize"], 10, 64)
	if pos == 0 || size == 0 || pos >= size {
		return nil // idle, completed, or stale action label
	}
	action := strings.TrimSpace(fields["mdResyncAction"])
	if action == "" {
		return nil
	}
	op := &ArrayOperation{
		Action:      action,
		Label:       arrayOperationLabel(action),
		State:       "running",
		Correcting:  fields["mdResyncCorr"] == "1",
		Percent:     100 * float64(pos) / float64(size),
		PositionKiB: pos,
		SizeKiB:     size,
	}
	if fields["mdResync"] == "0" {
		op.State = "paused"
	}
	op.Errors, _ = strconv.ParseUint(fields["sbSyncErrs"], 10, 64)
	return op
}

func arrayOperationLabel(action string) string {
	fields := strings.Fields(action)
	if len(fields) == 0 {
		return "Array operation"
	}
	switch fields[0] {
	case "check":
		for _, f := range fields[1:] {
			if f == "P" || f == "Q" {
				return "Parity check"
			}
		}
		return "Read check"
	case "recon":
		return "Data rebuild"
	case "clear":
		return "Data clear"
	case "sync":
		return "Parity sync"
	default:
		return "Array operation (" + action + ")"
	}
}

func readArrayOperation() *ArrayOperation {
	for _, path := range []string{"/var/local/emhttp/var.ini", "/proc/mdstat"} {
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		if op := parseArrayOperation(parseKeyValues(string(data))); op != nil {
			return op
		}
		// First readable source is authoritative even when idle;
		// do not let a stale fallback resurrect an operation.
		return nil
	}
	return nil
}

func parseKeyValues(text string) map[string]string {
	out := map[string]string{}
	for _, line := range strings.Split(text, "\n") {
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		out[strings.TrimSpace(key)] = strings.Trim(strings.TrimSpace(value), `"`)
	}
	return out
}
