package notify

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"image"
	"image/png"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/godbus/dbus/v5"
)

const (
	imageMaxSide  = 1024
	imageMaxBytes = 16 << 20
	imageGrace    = time.Minute
)

var (
	iconThemes   = []string{"Papirus-Dark", "Papirus", "hicolor"}
	iconSizes    = []string{"48x48", "64x64", "32x32", "scalable", "24x24", "128x128", "256x256"}
	iconContexts = []string{"apps", "status", "devices", "actions", "places", "mimetypes", "panel", "categories", "emblems"}
	iconCache    sync.Map
)

func imageDir() string {
	runtime := os.Getenv("XDG_RUNTIME_DIR")
	if runtime == "" {
		return ""
	}
	return filepath.Join(runtime, "hyprd", "notify")
}

// saveImage writes an image-data hint (iiibiiay) as a PNG named by its content and returns the path.
func saveImage(v dbus.Variant) string {
	fields, ok := v.Value().([]any)
	if !ok || len(fields) != 7 {
		return ""
	}
	w, _ := fields[0].(int32)
	h, _ := fields[1].(int32)
	stride, _ := fields[2].(int32)
	alpha, _ := fields[3].(bool)
	bits, _ := fields[4].(int32)
	channels, _ := fields[5].(int32)
	data, _ := fields[6].([]byte)

	want := int32(3)
	if alpha {
		want = 4
	}
	switch {
	case w <= 0 || h <= 0 || w > imageMaxSide || h > imageMaxSide:
		return ""
	case bits != 8 || channels != want || stride < w*channels:
		return ""
	case len(data) > imageMaxBytes || len(data) < int(stride)*int(h-1)+int(w*channels):
		return ""
	}

	img := image.NewNRGBA(image.Rect(0, 0, int(w), int(h)))
	for y := range int(h) {
		row := data[y*int(stride):]
		for x := range int(w) {
			px := row[x*int(channels):]
			o := img.PixOffset(x, y)
			img.Pix[o], img.Pix[o+1], img.Pix[o+2], img.Pix[o+3] = px[0], px[1], px[2], 0xff
			if alpha {
				img.Pix[o+3] = px[3]
			}
		}
	}

	dir := imageDir()
	if dir == "" {
		return ""
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return ""
	}
	sum := sha256.Sum256(buf.Bytes())
	path := filepath.Join(dir, hex.EncodeToString(sum[:8])+".png")
	if _, err := os.Stat(path); err == nil {
		_ = os.Chtimes(path, time.Now(), time.Now())
		return path
	}
	if err := writeFile(path, buf.Bytes()); err != nil {
		logf("image: %v", err)
		return ""
	}
	return path
}

// pruneImages removes decoded images no notice references, sparing ones written within imageGrace.
func pruneImages(keep map[string]bool) {
	dir := imageDir()
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		path := filepath.Join(dir, e.Name())
		info, err := e.Info()
		if keep[path] || err != nil || time.Since(info.ModTime()) < imageGrace {
			continue
		}
		_ = os.Remove(path)
	}
}

// resolveIcon maps an app_icon or image-path value to a file: a path, a file:// URI, or an icon theme name.
func resolveIcon(name string) string {
	name = strings.TrimSpace(name)
	if rest, ok := strings.CutPrefix(name, "file://"); ok {
		if p, err := url.PathUnescape(rest); err == nil {
			name = p
		}
	}
	switch {
	case name == "":
		return ""
	case filepath.IsAbs(name):
		if _, err := os.Stat(name); err != nil {
			return ""
		}
		return name
	case strings.ContainsRune(name, '/'):
		return ""
	}
	if path, ok := iconCache.Load(name); ok {
		return path.(string)
	}
	path := lookupIcon(name)
	iconCache.Store(name, path)
	return path
}

func lookupIcon(name string) string {
	var roots []string
	if home, err := os.UserHomeDir(); err == nil {
		roots = append(roots, filepath.Join(home, ".local", "share", "icons"))
	}
	roots = append(roots, "/usr/share/icons")
	for _, theme := range iconThemes {
		for _, root := range roots {
			for _, size := range iconSizes {
				for _, context := range iconContexts {
					for _, ext := range []string{".svg", ".png"} {
						path := filepath.Join(root, theme, size, context, name+ext)
						if _, err := os.Stat(path); err == nil {
							return path
						}
					}
				}
			}
		}
	}
	for _, ext := range []string{".svg", ".png"} {
		path := filepath.Join("/usr/share/pixmaps", name+ext)
		if _, err := os.Stat(path); err == nil {
			return path
		}
	}
	return ""
}
