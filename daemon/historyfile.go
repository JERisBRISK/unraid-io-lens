package main

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// Extended history lives under the pool root, which any user who can
// write to the pool can also write to. The daemon runs as root, so a
// link planted there must never redirect its reads or writes.

// openHistoryFile opens a file in the history directory without
// following a link in the last path element, and refuses anything
// that is not a regular file with exactly one name.
func openHistoryFile(path string, flag int, perm os.FileMode) (*os.File, error) {
	// O_NONBLOCK: opening a planted FIFO must fail, not hang the daemon.
	// O_TRUNC is applied only after the checks, so a hard link to
	// another file is refused before its content is lost.
	f, err := os.OpenFile(path,
		flag&^os.O_TRUNC|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, perm)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.Mode().IsRegular() || st.Nlink != 1 {
		f.Close()
		return nil, fmt.Errorf("%s is not a plain file; remove it and retry",
			filepath.Base(path))
	}
	if flag&os.O_TRUNC != 0 {
		if err := f.Truncate(0); err != nil {
			f.Close()
			return nil, err
		}
	}
	return f, nil
}

// checkHistoryDir refuses a history directory that is, or sits in, a
// link. Directories that do not exist yet are fine.
func checkHistoryDir(dir string) error {
	for _, p := range []string{filepath.Dir(dir), dir} {
		info, err := os.Lstat(p)
		if os.IsNotExist(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if !info.IsDir() {
			return fmt.Errorf("retained history: %s is not a real directory", p)
		}
	}
	return nil
}
