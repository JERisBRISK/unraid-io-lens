package main

import "testing"

func TestParseArrayOperationParityCheck(t *testing.T) {
	op := parseArrayOperation(map[string]string{
		"mdResyncAction": "check P",
		"mdResyncCorr":   "1",
		"mdResync":       "17578328012",
		"mdResyncPos":    "1846536876",
		"mdResyncSize":   "17578328012",
		"sbSyncErrs":     "0",
	})
	if op == nil || op.Label != "Parity check" || op.State != "running" ||
		!op.Correcting || op.Percent < 10.4 || op.Percent > 10.6 {
		t.Fatalf("parity check parsed wrong: %+v", op)
	}
}

func TestParseArrayOperationPausedAndIdle(t *testing.T) {
	paused := parseArrayOperation(map[string]string{
		"mdResyncAction": "recon 2", "mdResync": "0",
		"mdResyncPos": "50", "mdResyncSize": "100",
	})
	if paused == nil || paused.Label != "Data rebuild" ||
		paused.State != "paused" || paused.Percent != 50 {
		t.Fatalf("paused rebuild parsed wrong: %+v", paused)
	}
	for _, fields := range []map[string]string{
		{"mdResyncAction": "check P", "mdResyncPos": "0", "mdResyncSize": "100"},
		{"mdResyncAction": "check P", "mdResyncPos": "100", "mdResyncSize": "100"},
		{"mdResyncPos": "50", "mdResyncSize": "100"},
	} {
		if op := parseArrayOperation(fields); op != nil {
			t.Fatalf("idle/stale operation not nil: %+v", op)
		}
	}
}

func TestParseKeyValuesQuoted(t *testing.T) {
	fields := parseKeyValues("mdResyncAction=\"check P Q\"\nmdResyncPos=\"42\"\n")
	if fields["mdResyncAction"] != "check P Q" || fields["mdResyncPos"] != "42" {
		t.Fatalf("quoted fields parsed wrong: %+v", fields)
	}
}
