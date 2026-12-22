package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path"
	"strconv"
	"strings"
	"time"
)

// SMBOpenFile is one open file from smbstatus --json, reduced to what
// attribution needs. This is the reliable SMB source: fanotify
// accessor events can go missing for async/io_uring/writeback writes,
// but smbstatus always knows which client holds which file open.
type SMBOpenFile struct {
	Share   string `json:"share"`
	Rel     string `json:"rel"`
	Client  string `json:"client"`
	User    string `json:"user"`
	PID     int    `json:"pid"`
	Access  string `json:"access,omitempty"` // access_mask text, e.g. "R", "RW"
	Deleted bool   `json:"deleted"`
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
//  "num_pending_deletes": 0, "opens": {"1602678/1795": {...}}}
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

// parseSMBStatus tolerantly extracts open files from smbstatus --json
// output (Samba 4.x). Sessions/open_files may be objects keyed by id
// or arrays depending on version; both are accepted.
func parseSMBStatus(data []byte) ([]SMBOpenFile, error) {
	var root struct {
		Sessions  json.RawMessage `json:"sessions"`
		OpenFiles json.RawMessage `json:"open_files"`
	}
	if err := json.Unmarshal(data, &root); err != nil {
		return nil, err
	}
	sessions, err := decodeMapOrList[smbSession](root.Sessions)
	if err != nil {
		return nil, err
	}
	files, err := decodeMapOrList[smbFile](root.OpenFiles)
	if err != nil {
		return nil, err
	}
	byPID := make(map[int]struct{ client, user string })
	for _, s := range sessions {
		client := s.RemoteMachine
		if client == "" {
			client = s.Hostname
		}
		byPID[int(s.ServerID.PID)] = struct{ client, user string }{client, s.Username}
	}
	var out []SMBOpenFile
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
			if s, ok := byPID[pid]; ok {
				of.Client, of.User = s.client, s.user
			}
			out = append(out, of)
		}
		if len(f.Opens) == 0 {
			emit(int(f.ServerID.PID), "")
			continue
		}
		for _, o := range f.Opens {
			emit(int(o.ServerID.PID), o.AccessMask.Text)
		}
	}
	return out, nil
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

func smbOpenFiles() ([]SMBOpenFile, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	// Absolute path first (verified /usr/bin/smbstatus on Unraid
	// 7.2.9): never let a PATH entry choose what root executes.
	bin := "smbstatus"
	for _, cand := range []string{"/usr/bin/smbstatus", "/usr/sbin/smbstatus"} {
		if st, err := os.Stat(cand); err == nil && !st.IsDir() {
			bin = cand
			break
		}
	}
	out, err := exec.CommandContext(ctx, bin, "--json").Output()
	if err != nil {
		return nil, err
	}
	return parseSMBStatus(out)
}

// enrichWithSMB adds smbstatus-derived sources to joined rows whose
// relative path matches an SMB open file.
func enrichWithSMB(rows []*JoinedRow, open []SMBOpenFile) {
	byRel := make(map[string][]SMBOpenFile)
	for _, f := range open {
		byRel[f.Rel] = append(byRel[f.Rel], f)
	}
	for _, r := range rows {
		for _, f := range byRel[r.Rel] {
			label := "smbd"
			if f.Client != "" {
				label += " " + f.Client
			}
			label += " (smbstatus)"
			r.Sources = appendUnique(r.Sources, label)
		}
	}
}
