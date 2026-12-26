package installer

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"

	"dotfiles/cmds/internal/dctl/binaries"
	"dotfiles/cmds/internal/dctl/iso"
	"dotfiles/cmds/internal/dctl/packages"
	"dotfiles/cmds/internal/dctl/secureboot"
)

type prep struct {
	wg      sync.WaitGroup
	disks   survey
	targets packages.Targets
	errs    [5]error
}

func (s *session) prepare(ctx context.Context) *prep {
	p := &prep{}
	p.wg.Go(func() {
		boot, out, err := s.lsblk(ctx)
		if err == nil {
			p.disks, err = scan(out, boot)
		}
		p.errs[0] = err
	})
	p.wg.Go(func() { p.errs[1] = iso.VerifyPayload(ctx, s.path(iso.Payload)) })
	p.wg.Go(func() {
		var fw secureboot.Firmware
		fw, p.errs[2] = secureboot.Read(s.path("/sys/firmware/efi"))
		if p.errs[2] == nil && !fw.UEFI {
			p.errs[2] = errors.New("not booted with UEFI; reboot the dctl ISO in UEFI mode")
		}
	})
	p.wg.Go(func() { p.targets, p.errs[3] = packages.ReadTargets(s.path(iso.Targets)) })
	p.wg.Go(func() {
		for _, name := range binaries.Names {
			path := s.binary(name)
			info, err := os.Stat(path)
			if err != nil {
				p.errs[4] = fmt.Errorf("incomplete ISO: %w", err)
				return
			}
			if !info.Mode().IsRegular() || info.Size() == 0 {
				p.errs[4] = fmt.Errorf("incomplete ISO: expected a nonempty file at %s", path)
				return
			}
		}
	})
	return p
}

func (s *session) binary(name string) string {
	if name == "dctl" {
		return s.exe
	}
	return s.path(iso.Bin, name)
}

func (p *prep) wait() error {
	p.wg.Wait()
	return errors.Join(p.errs[:]...)
}

func (s *session) lsblk(ctx context.Context) (boot string, out []byte, err error) {
	cmdline, err := os.ReadFile(s.path("/proc/cmdline"))
	if err != nil {
		return "", nil, err
	}
	for field := range strings.FieldsSeq(string(cmdline)) {
		if v, ok := strings.CutPrefix(field, "archisosearchuuid="); ok {
			boot = "/dev/disk/by-uuid/" + v
		}
	}
	if boot == "" {
		return "", nil, errors.New("boot medium not identified: no archisosearchuuid= in /proc/cmdline")
	}
	out, err = s.sh.output(ctx, "lsblk", "-J", "-b", "-o", "NAME,PATH,TYPE,SIZE,RO,RM,TRAN,MODEL,SERIAL,WWN,LOG-SEC,UUID,PARTUUID,LABEL,FSTYPE,PARTLABEL,MOUNTPOINTS")
	return boot, out, err
}
