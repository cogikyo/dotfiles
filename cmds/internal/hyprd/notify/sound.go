package notify

import (
	"os/exec"
	"path/filepath"
	"strconv"

	"dotfiles/cmds/internal/config"
)

type sound struct {
	path   string
	volume int
}

// play queues a sound unless quiet or share mode silences it; the full lock does not.
func (n *Notifier) play(name string, volume int) {
	if name == "" || name == "none" || n.store.Quiet() || n.state.GetScreenShare() {
		return
	}
	if volume == 0 {
		volume = n.config().Notify.DefaultVolume
	}
	if volume == 0 {
		volume = 100
	}
	s := sound{path: filepath.Join(config.ExpandPath(soundsDir), name+".ogg"), volume: volume}
	select {
	case n.sounds <- s:
	default:
		logf("sound queue full; dropped %s", name)
	}
}

func playSounds(queue <-chan sound) {
	for s := range queue {
		volume := strconv.Itoa(s.volume * 65536 / 100)
		if err := exec.Command("paplay", "--property=media.role=event", "--volume="+volume, s.path).Run(); err != nil {
			logf("sound %s: %v", s.path, err)
		}
	}
}
