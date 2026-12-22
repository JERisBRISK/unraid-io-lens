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
	Share   string // share name, e.g. media
	Rel     string // share-relative path, e.g. media/Movies/x.iso
	Client  string // remote machine address/hostname
	User    string
	PID     int
	Deleted bool
}

// parseSMBStatus tolerantly extracts open files from smbstatus --json
// output (Samba 4.x). Unknown/missing fields are skipped, not fatal.
func parseSMBStatus(data []byte) ([]SMBOpenFile, error) {
	var root struct {
		Sessions map[string]struct {
			RemoteMachine string `json:"remote_machine"`
			Hostname      string `json:"hostname"`
			Username      string `json:"username"`
			ServerID      struct {
				PID int `json:"pid"`
			} `json:"server_id"`
		} `json:"sessions"`
		OpenFiles map[string]struct {
			SharePath string `json:"sharepath"`
			Filename  string `json:"filename"`
			Deleted   bool   `json:"deleted"`
			ServerID  struct {
				PID int `json:"pid"`
			} `json:"server_id"`
		} `json:"open_files"`
	}
	if err := json.Unmarshal(data, &root); err != nil {
		return nil, err
	}
	byPID := make(map[int]struct{ client, user string })
	for _, s := range root.Sessions {
		client := s.RemoteMachine
		if client == "" {
			client = s.Hostname
		}
		byPID[s.ServerID.PID] = struct{ client, user string }{client, s.Username}
	}
	var out []SMBOpenFile
	for _, f := range root.OpenFiles {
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
