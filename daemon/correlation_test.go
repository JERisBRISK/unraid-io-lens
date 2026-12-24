package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestCorrelationIDSortableAndUniqueAcrossBoots(t *testing.T) {
	boot := time.Date(2026, 12, 24, 20, 8, 55, 123456789, time.UTC)
	a := correlationIDFor(boot, "a1b2c3d4", 42)
	b := correlationIDFor(boot, "a1b2c3d4", 43)
	laterBoot := correlationIDFor(boot.Add(time.Nanosecond), "00000000", 1)
	if !(a < b && b < laterBoot) {
		t.Fatalf("correlation IDs not sortable: %q %q %q", a, b, laterBoot)
	}
	if a != "20261224T200855.123456789Z-a1b2c3d4-000000000042" {
		t.Fatalf("correlation ID shape: %q", a)
	}
	// Same boot instant, different random suffix: still unique.
	if correlationIDFor(boot, "a1b2c3d4", 1) ==
		correlationIDFor(boot, "e5f60718", 1) {
		t.Fatal("boot random suffix must separate same-instant boots")
	}
}

func TestSnapshotWindowIdentityAndUTCMarshal(t *testing.T) {
	snap := buildSnapshot(newAggregator(), newMetadataStore(),
		nil, nil, 2, 10, 0, nil)
	if snap.CorrelationID == "" || snap.Sequence == 0 ||
		snap.BootEpoch.IsZero() {
		t.Fatalf("snapshot identity missing: %+v", snap)
	}
	if !snap.WindowEnd.Equal(snap.Time) ||
		snap.WindowEnd.Sub(snap.WindowStart) != 2*time.Second {
		t.Fatalf("window bounds wrong: %v..%v time %v",
			snap.WindowStart, snap.WindowEnd, snap.Time)
	}
	hp := historyPoint(snap)
	if hp.CorrelationID != snap.CorrelationID ||
		hp.Sequence != snap.Sequence {
		t.Fatalf("history point must inherit window identity")
	}
	rec := makeRetainedRecord(snap, true)
	if rec.CorrelationID != snap.CorrelationID ||
		rec.Sequence != snap.Sequence ||
		!rec.BootEpoch.Equal(snap.BootEpoch) {
		t.Fatalf("retained record must inherit window identity")
	}
	raw, err := json.Marshal(snap)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"correlation_id":"`+
		snap.CorrelationID+`"`) {
		t.Fatalf("snapshot JSON missing correlation id: %s", raw)
	}
	// Stored instants are UTC RFC3339Nano (Z suffix), never a
	// local offset pair.
	var probe struct {
		Time        string `json:"time"`
		WindowStart string `json:"window_start"`
		BootEpoch   string `json:"boot_epoch"`
	}
	if err := json.Unmarshal(raw, &probe); err != nil {
		t.Fatal(err)
	}
	for _, v := range []string{probe.Time, probe.WindowStart,
		probe.BootEpoch} {
		if !strings.HasSuffix(v, "Z") {
			t.Fatalf("stored instant not UTC: %q", v)
		}
	}
}

func TestLegacyRecordTimesNormalizeToUTC(t *testing.T) {
	loc := time.FixedZone("PST", -8*3600)
	local := time.Date(2026, 12, 24, 12, 0, 55, 123456789, loc)
	rec := retainedRecord{
		Version: 1, Time: local, WindowSec: 2,
		Reads: []*JoinedRow{{Rel: "media/a", LastSeen: local}},
		Metadata: []MetadataEvent{{Time: local, Type: "rename",
			Old: "media/a", New: "media/b", Disk: "cache",
			Source: "smbd", Count: 1}},
	}
	agg := aggregateRetainedRecord(rec)
	if agg.Time.Location() != time.UTC ||
		agg.Time.Hour() != 20 || agg.Time.Nanosecond() != 123456789 {
		t.Fatalf("legacy record time not migrated to UTC: %v", agg.Time)
	}
	if agg.WindowEnd.Sub(agg.WindowStart) != 2*time.Second {
		t.Fatalf("legacy window bounds not derived: %v..%v",
			agg.WindowStart, agg.WindowEnd)
	}
	if len(agg.MetaAgg) != 1 ||
		agg.MetaAgg[0].EventTimeLast.Hour() != 20 {
		t.Fatalf("aggregate metadata event time not preserved: %+v",
			agg.MetaAgg)
	}
}
