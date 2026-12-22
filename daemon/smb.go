package main

import (
	"context"
	"encoding/json"
	"os/exec"
	"path"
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
	Deleted bool   `json:"deleted"`
}

type smbSession struct {
	RemoteMachine string `json:"remote_machine"`
	Hostname      string `json:"hostname"`
	Username      string `json:"username"`
	ServerID      struct {
		PID int `json:"pid"`
	} `json:"server_id"`
}

type smbFile struct {
	SharePath string `json:"sharepath"`
	Filename  string `json:"filename"`
	Deleted   bool   `json:"deleted"`
	ServerID  struct {
		PID int `json:"pid"`
	} `json:"server_id"`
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
		byPID[s.ServerID.PID] = struct{ client, user string }{client, s.Username}
	}
	var out []SMBOpenFile
	for _, f := range files {
		share := path.Base(strings.TrimSuffix(f.SharePath, "/"))
		rel := share
		if f.Filename != "" && f.Filename != "." {
			rel = share + "/" + strings.TrimPrefix(f.Filename, "/")
		}
		of := SMBOpenFile{
			Share: share, Rel: rel, PID: f.ServerID.PID, Deleted: f.Deleted,
		}
		if s, ok := byPID[f.ServerID.PID]; ok {
			of.Client, of.User = s.client, s.user
		}
		out = append(out, of)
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
	out, err := exec.CommandContext(ctx, "smbstatus", "--json").Output()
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
