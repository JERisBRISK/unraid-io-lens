package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// SMBClient is one authenticated SMB session's identity.
type SMBClient struct {
	Client string
	User   string
}

// SMBStatus is everything attribution needs from one smbstatus run:
// open files, plus session pid -> client so an accessor pid can be
// resolved even when its file is not (or no longer) in open_files.
type SMBStatus struct {
	Open         []SMBOpenFile
	ClientsByPID map[int]SMBClient
}

// SMBOpenFile is one open file from smbstatus --json, reduced to what
// attribution needs. This is the reliable SMB source: fanotify
// accessor events can go missing for async/io_uring/writeback writes,
// but smbstatus always knows which client holds which file open.
type SMBOpenFile struct {
	Share   string `json:"share,omitempty"`
	Rel     string `json:"rel,omitempty"`
	Client  string `json:"client,omitempty"`
	User    string `json:"user,omitempty"`
	PID     int    `json:"pid,omitempty"`
	Access  string `json:"access,omitempty"` // access_mask text, e.g. "R", "RW"
	Deleted bool   `json:"deleted,omitempty"`
	// Aggregate marks a filename-redacted row collapsed by
	// client/user/share/pid/access: Rel is "[REDACTED]" and
	// Count is the number of open files in the group. The
	// identity fields themselves are preserved.
	Aggregate bool `json:"aggregate,omitempty"`
	Count     int  `json:"count,omitempty"`
}

// flexInt accepts a JSON number or a numeric string. Samba 4.22 emits
// server_id.pid as a string ("1602678"); older/other builds use a
// number. Verified live on Unraid 7.2.9 / smbstatus 4.22.10,
// 2026-12-22: the string form made a plain int field fail the whole
// parse, which is why the SMB section silently never appeared.
type flexInt int

func (f *flexInt) UnmarshalJSON(data []byte) error {
	s := strings.Trim(string(data), `"`)
	if s == "" || s == "null" {
		*f = 0
		return nil
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return err
	}
	*f = flexInt(n)
	return nil
}

type smbServerID struct {
	PID flexInt `json:"pid"`
}

type smbSession struct {
	RemoteMachine string      `json:"remote_machine"`
	Hostname      string      `json:"hostname"`
	Username      string      `json:"username"`
	ServerID      smbServerID `json:"server_id"`
}

// smbOpen is one entry of an open file's "opens" map (key "pid/fd") in
// the real Samba 4.22 schema.
type smbOpen struct {
	ServerID   smbServerID `json:"server_id"`
	AccessMask struct {
		Text string `json:"text"`
	} `json:"access_mask"`
}

// smbFile matches the real smbstatus --json open_files entry:
// {"service_path": "/mnt/user/media", "filename": "Movies/x.iso",
//
//	"num_pending_deletes": 0, "opens": {"1602678/1795": {...}}}
//
// keyed in the parent map by full path. sharepath/server_id/deleted
// are accepted too for other Samba versions.
type smbFile struct {
	ServicePath       string             `json:"service_path"`
	SharePath         string             `json:"sharepath"`
	Filename          string             `json:"filename"`
	Deleted           bool               `json:"deleted"`
	NumPendingDeletes int                `json:"num_pending_deletes"`
	ServerID          smbServerID        `json:"server_id"`
	Opens             map[string]smbOpen `json:"opens"`
}

// parseSMBStatus tolerantly extracts open files and sessions from
// smbstatus --json output (Samba 4.x). Sessions/open_files may be
// objects keyed by id or arrays depending on version; both accepted.
func parseSMBStatus(data []byte) (SMBStatus, error) {
	var st SMBStatus
	var root struct {
		Sessions  json.RawMessage `json:"sessions"`
		OpenFiles json.RawMessage `json:"open_files"`
	}
	if err := json.Unmarshal(data, &root); err != nil {
		return st, err
	}
	sessions, err := decodeMapOrList[smbSession](root.Sessions)
	if err != nil {
		return st, err
	}
	files, err := decodeMapOrList[smbFile](root.OpenFiles)
	if err != nil {
		return st, err
	}
	st.ClientsByPID = make(map[int]SMBClient)
	for _, s := range sessions {
		client := s.RemoteMachine
		if client == "" {
			client = s.Hostname
		}
		st.ClientsByPID[int(s.ServerID.PID)] = SMBClient{client, s.Username}
	}
	for _, f := range files {
		sharePath := f.ServicePath
		if sharePath == "" {
			sharePath = f.SharePath
		}
		share := path.Base(strings.TrimSuffix(sharePath, "/"))
		rel := share
		if f.Filename != "" && f.Filename != "." {
			rel = share + "/" + strings.TrimPrefix(f.Filename, "/")
		}
		deleted := f.Deleted || f.NumPendingDeletes > 0
		emit := func(pid int, access string) {
			of := SMBOpenFile{
				Share: share, Rel: rel, PID: pid,
				Access: access, Deleted: deleted,
			}
			if s, ok := st.ClientsByPID[pid]; ok {
				of.Client, of.User = s.Client, s.User
			}
			st.Open = append(st.Open, of)
		}
		if len(f.Opens) == 0 {
			emit(int(f.ServerID.PID), "")
			continue
		}
		for _, o := range f.Opens {
			emit(int(o.ServerID.PID), o.AccessMask.Text)
		}
	}
	// open_files/opens arrive as JSON maps; sort so rows never
	// swap between polls.
	sort.Slice(st.Open, func(i, j int) bool {
		if st.Open[i].Rel != st.Open[j].Rel {
			return naturalLess(st.Open[i].Rel, st.Open[j].Rel)
		}
		if st.Open[i].PID != st.Open[j].PID {
			return st.Open[i].PID < st.Open[j].PID
		}
		return st.Open[i].Access < st.Open[j].Access
	})
	return st, nil
}

func decodeMapOrList[T any](raw json.RawMessage) ([]T, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}
	var list []T
	if err := json.Unmarshal(raw, &list); err == nil {
		return list, nil
	}
	var m map[string]T
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, err
	}
	for _, v := range m {
		list = append(list, v)
	}
	return list, nil
}

func fetchSMBStatus() (SMBStatus, error) {
	var st SMBStatus
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	// Absolute path first (verified /usr/bin/smbstatus on Unraid
	// 7.2.9): never let a PATH entry choose what root executes.
	bin := "smbstatus"
	for _, cand := range []string{"/usr/bin/smbstatus", "/usr/sbin/smbstatus"} {
		if fi, err := os.Stat(cand); err == nil && !fi.IsDir() {
			bin = cand
			break
		}
	}
	out, err := exec.CommandContext(ctx, bin, "--json").Output()
	if err != nil {
		return st, err
	}
	return parseSMBStatus(out)
}

// smbLabel is the one clean source label for an SMB client.
func smbLabel(c SMBClient) string {
	label := "SMB"
	if c.Client != "" {
		label += " " + c.Client
	}
	if c.User != "" {
		label += " (" + c.User + ")"
	}
	return label
}

// isSMBSourceLabel reports whether a source label refers to an SMB
// accessor in any form we have ever emitted: truncated comm
// ("smbd[192.0.2.5"), generic, cmdline-recovered, or smbstatus.
func isSMBSourceLabel(s string) bool {
	return strings.HasPrefix(s, "smbd") || strings.HasPrefix(s, "SMB ")
}

// enrichWithSMB resolves each row's SMB source to ONE clean label
// per distinct client. Clients are found via open_files path match
// AND via session pid match on the row's accessor pids (the file
// need not be open). When a client is known, every other SMB-form
// label for the row (truncated comm, generic) is dropped — they
// were the same client. When no client is known, truncated forms
// collapse to one honest generic label.
func enrichWithSMB(rows []*JoinedRow, st SMBStatus) {
	byRel := make(map[string][]SMBOpenFile)
	for _, f := range st.Open {
		byRel[f.Rel] = append(byRel[f.Rel], f)
	}
	for _, r := range rows {
		clients := make(map[string]SMBClient)
		add := func(c SMBClient) {
			if c.Client != "" || c.User != "" {
				clients[c.Client+"|"+c.User] = c
			}
		}
		for _, f := range byRel[r.Rel] {
			add(SMBClient{f.Client, f.User})
		}
		for _, pid := range r.PIDs {
			if c, ok := st.ClientsByPID[int(pid)]; ok {
				add(c)
			}
		}
		if len(clients) > 0 {
			kept := r.Sources[:0]
			for _, s := range r.Sources {
				if !isSMBSourceLabel(s) {
					kept = append(kept, s)
				}
			}
			r.Sources = kept
			labels := make([]string, 0, len(clients))
			for _, c := range clients {
				labels = append(labels, smbLabel(c))
			}
			sort.Strings(labels)
			for _, l := range labels {
				r.Sources = appendUnique(r.Sources, l)
			}
		} else {
			for i, s := range r.Sources {
				if strings.HasPrefix(s, "smbd[") || s == "smbd" {
					r.Sources[i] = "smbd (SMB client)"
				}
			}
			// Dedupe after normalization.
			seen := make(map[string]bool)
			kept := r.Sources[:0]
			for _, s := range r.Sources {
				if !seen[s] {
					seen[s] = true
					kept = append(kept, s)
				}
			}
			r.Sources = kept
		}
		sort.Strings(r.Sources)
	}
}

// smbCache refreshes smbstatus off the event-drain path, at
// most every 5s. Snapshot assembly reads the last good result
// and never blocks on a subprocess (3s timeout) while
// fanotify queues fill.
type smbCache struct {
	mu sync.Mutex
	// captureFilenames=false caches filename-redacted
	// identity rows plus session clients by pid. Full open
	// file paths are transient refresh-loop processing and
	// are scrubbed before they reach this RAM cache; client,
	// user, share, pid, and access identity remain.
	captureFilenames bool
	st               SMBStatus
	aggregate        []SMBOpenFile
	clients          map[int]SMBClient
	ok               bool
	at               time.Time
}

var smbCached = smbCache{captureFilenames: true}

func (c *smbCache) setCapture(capture bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.captureFilenames = capture
	if !capture {
		// Defensive: no full open-file path may survive.
		c.aggregate = aggregateSMBOpen(c.st.Open)
		c.clients = c.st.ClientsByPID
		c.st = SMBStatus{}
	}
}

func (c *smbCache) get() (SMBStatus, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.st, c.ok
}

// getAggregate returns filename-redacted identity rows plus
// session clients for source enrichment. If a full status is
// somehow present (tests, mode switch race), it is collapsed
// transiently and never returned as-is.
func (c *smbCache) getAggregate() ([]SMBOpenFile, SMBStatus, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.ok {
		return nil, SMBStatus{}, false
	}
	clients := c.clients
	if clients == nil {
		clients = c.st.ClientsByPID
	}
	st := SMBStatus{ClientsByPID: clients}
	if c.aggregate != nil {
		return append([]SMBOpenFile(nil), c.aggregate...), st, true
	}
	return aggregateSMBOpen(c.st.Open), st, true
}

func (c *smbCache) refreshLoop(stop <-chan struct{}) {
	for {
		if st, err := fetchSMBStatus(); err == nil {
			c.mu.Lock()
			if c.captureFilenames {
				c.st, c.aggregate, c.clients = st, nil, nil
			} else {
				c.aggregate = aggregateSMBOpen(st.Open)
				c.clients = st.ClientsByPID
				c.st = SMBStatus{}
			}
			c.ok, c.at = true, time.Now()
			c.mu.Unlock()
		}
		select {
		case <-stop:
			return
		case <-time.After(5 * time.Second):
		}
	}
}
