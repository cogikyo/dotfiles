package installer

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"dotfiles/cmds/internal/dctl/secureboot"
)

func (s *session) validate(ctx context.Context, p plan) error {
	dir := s.path(target, esp)
	ukis, err := filepath.Glob(filepath.Join(dir, "EFI", "Linux", "*.efi"))
	if err != nil {
		return err
	}
	if len(ukis) == 0 {
		return errors.New("no UKI in /boot/EFI/Linux")
	}
	conf, err := os.ReadFile(filepath.Join(dir, "limine.conf"))
	if err != nil {
		return err
	}
	want := "rd.luks.name=" + p.LUKSID + "=" + mapper
	var errs []error
	wantLimine, err := os.ReadFile(s.path(target, "usr", "share", "limine", "BOOTX64.EFI"))
	switch {
	case err != nil:
		errs = append(errs, fmt.Errorf("read packaged limine binary: %w", err))
	case len(wantLimine) == 0:
		errs = append(errs, errors.New("packaged /usr/share/limine/BOOTX64.EFI is empty"))
	default:
		for _, rel := range []string{filepath.Join("EFI", "limine", "limine_x64.efi"), filepath.Join("EFI", "BOOT", "BOOTX64.EFI")} {
			got, err := os.ReadFile(filepath.Join(dir, rel))
			switch {
			case err != nil:
				errs = append(errs, fmt.Errorf("missing bootloader %s: %w", rel, err))
			case !bytes.Equal(got, wantLimine):
				errs = append(errs, fmt.Errorf("bootloader %s (%d bytes) does not match /usr/share/limine/BOOTX64.EFI (%d bytes)", rel, len(got), len(wantLimine)))
			}
		}
	}
	for _, uki := range ukis {
		name := filepath.Base(uki)
		if !strings.Contains(string(conf), name) {
			errs = append(errs, fmt.Errorf("limine.conf has no entry for %s", name))
		}
		cmdline, embedded, err := secureboot.Cmdline(uki)
		switch {
		case err != nil:
			errs = append(errs, err)
		case embedded && !strings.Contains(cmdline, want):
			errs = append(errs, fmt.Errorf("%s cmdline %q lacks %s", name, cmdline, want))
		case !embedded && !strings.Contains(string(conf), want):
			errs = append(errs, fmt.Errorf("%s has no embedded cmdline and limine.conf lacks %s", name, want))
		}
	}
	espOut, err := s.sh.output(ctx, "blkid", "-s", "UUID", "-o", "value", p.Disk.part(1))
	switch got := strings.TrimSpace(string(espOut)); {
	case err != nil:
		errs = append(errs, err)
	case !strings.EqualFold(got, p.ESPID):
		errs = append(errs, fmt.Errorf("ESP UUID on %s is %q, fstab names %s", p.Disk.part(1), got, p.ESPID))
	}
	out, err := s.sh.output(ctx, "blkid", "-s", "UUID", "-o", "value", p.Disk.part(2))
	switch got := strings.TrimSpace(string(out)); {
	case err != nil:
		errs = append(errs, err)
	case got != p.LUKSID:
		errs = append(errs, fmt.Errorf("LUKS UUID on %s is %s, cmdline names %s", p.Disk.part(2), got, p.LUKSID))
	}
	if err := errors.Join(errs...); err != nil {
		return err
	}
	s.u.OK("boot entries match %s (LUKS UUID %s) and %s (ESP UUID %s)", p.Disk.part(2), p.LUKSID, p.Disk.part(1), p.ESPID)
	return nil
}
