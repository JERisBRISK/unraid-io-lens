package main

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"sync/atomic"
	"time"
)

// Timestamp and correlation model.
//
// Every stored instant is UTC and marshals as RFC3339Nano
// (Go's time.Time JSON form once the value is in UTC): one
// instant per snapshot/record/event, never a local/UTC pair.
// Display zones are a presentation transform in the browser;
// sorting, ranges, and copy/export use the stored UTC instant.
//
// A capture window (one daemon tick: RAM snapshot, history
// point, and extended-history record are the same window) is
// identified by a Correlation ID:
//
//	20261224T200855.123456789Z-a1b2c3d4-000000000042
//	\________ boot epoch ______/ \_rand_/ \_sequence_/
//
// The boot epoch is the daemon process start instant (UTC,
// nanosecond precision), the random suffix keeps IDs unique
// even if two boots land in the same nanosecond, and the
// zero-padded sequence is monotonic within the boot. The
// whole string sorts lexicographically by boot, then window.
// Rows inherit their window's ID in the UI/export/search
// layer; metadata events additionally carry their own event
// sequence and the correlation ID of the window that drained
// them into extended history.
var (
	daemonBootEpoch  = time.Now().UTC()
	daemonBootRandom = newBootRandom()
	captureSequence  atomic.Uint64
)

func newBootRandom() string {
	var b [4]byte
	if _, err := rand.Read(b[:]); err != nil {
		// crypto/rand failure is vanishingly unlikely; the
		// nanosecond boot epoch still separates restarts.
		return "00000000"
	}
	return hex.EncodeToString(b[:])
}

// bootEpochStamp renders the boot epoch compactly and
// sortably, always with nanoseconds so lexicographic order
// is chronological order.
func bootEpochStamp(t time.Time) string {
	t = t.UTC()
	return fmt.Sprintf("%s.%09dZ",
		t.Format("20060102T150405"), t.Nanosecond())
}

func correlationIDFor(bootEpoch time.Time, bootRandom string,
	sequence uint64) string {
	return fmt.Sprintf("%s-%s-%012d",
		bootEpochStamp(bootEpoch), bootRandom, sequence)
}

// captureIdentity is one window's correlation facts.
type captureIdentity struct {
	BootEpoch     time.Time
	Sequence      uint64
	CorrelationID string
}

// nextCaptureIdentity allocates the next window identity.
// Called once per built snapshot, so RAM history points and
// the extended record for the same tick share the ID.
func nextCaptureIdentity() captureIdentity {
	seq := captureSequence.Add(1)
	return captureIdentity{
		BootEpoch: daemonBootEpoch,
		Sequence:  seq,
		CorrelationID: correlationIDFor(
			daemonBootEpoch, daemonBootRandom, seq),
	}
}

// utcTime normalizes an instant for storage: UTC location,
// so JSON marshaling emits RFC3339Nano with a Z suffix.
// The zero time stays zero (omitempty fields rely on it).
func utcTime(t time.Time) time.Time {
	if t.IsZero() {
		return t
	}
	return t.UTC()
}

// windowBounds returns the capture window [start, end] for a
// snapshot taken at end over windowSec seconds. The stored
// record/snapshot time is the window end; window_sec is the
// duration, so start is derived, never a second clock read.
func windowBounds(end time.Time, windowSec float64) (time.Time, time.Time) {
	end = utcTime(end)
	if windowSec <= 0 {
		return end, end
	}
	start := end.Add(-time.Duration(windowSec * float64(time.Second)))
	return utcTime(start), end
}
