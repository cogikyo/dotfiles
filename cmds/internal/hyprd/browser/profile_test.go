package browser

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestFirefoxProfileRunningFollowsParentlock(t *testing.T) {
	dir := t.TempDir()
	p := firefoxProfile{Root: dir}
	if err := os.Symlink(fmt.Sprintf("127.0.0.1:+%d", os.Getpid()), filepath.Join(dir, "lock")); err != nil {
		t.Fatal(err)
	}
	if p.running() {
		t.Fatal("running() = true with only a live-PID lock symlink")
	}

	f, err := os.OpenFile(filepath.Join(dir, ".parentlock"), os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o666)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if p.running() {
		t.Fatal("running() = true with an unlocked .parentlock")
	}

	lk := unix.Flock_t{Type: unix.F_WRLCK, Whence: io.SeekStart}
	if err := unix.FcntlFlock(f.Fd(), unix.F_SETLK, &lk); err != nil {
		t.Fatal(err)
	}
	if !p.running() {
		t.Fatal("running() = false while .parentlock is fcntl-locked")
	}
}
