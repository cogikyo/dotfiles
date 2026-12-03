package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	statsBodyCap   = 4096
	flushDebounce  = 30 * time.Second
	persistedPerms = 0o600
	stateDirPerms  = 0o700
)

type persistedStats struct {
	Status  string    `json:"status"`
	Current Session   `json:"current"`
	History []Session `json:"history"`
}

type statsDeps struct {
	statePath    string
	vilPath      string
	bindsLuaPath string
	now          func() time.Time
	discover     func() svalNodes
	readLive     func(vialPath string) (*Keymap, error)
	loadBinds    func(bindsLuaPath string) map[string]hyprBind
	isLocked     func() bool
	runHID       func(ctx context.Context, emit func(captureEvent))
	runHypr      func(ctx context.Context, emit func(hyprEvent))
}

type statsService struct {
	deps statsDeps

	opMu     sync.Mutex
	mu       sync.Mutex
	tr       *tracker
	dirty    bool
	closed   bool
	hidStop  context.CancelFunc
	hidDone  chan struct{}
	hyprStop context.CancelFunc
	hyprDone chan struct{}

	capCh    chan captureEvent
	hyprCh   chan hyprEvent
	loopStop context.CancelFunc
	loopDone chan struct{}
}

func defaultStatsDeps(vilPath, bindsLuaPath string) statsDeps {
	return statsDeps{
		statePath:    statsStatePath(),
		vilPath:      vilPath,
		bindsLuaPath: bindsLuaPath,
		now:          time.Now,
		discover:     discoverSvalboard,
		readLive:     readLiveKeymap,
		loadBinds:    loadBindTable,
		isLocked:     hyprLocked,
		runHID:       runHIDCapture,
		runHypr:      runHyprWatch,
	}
}

func newStatsService(deps statsDeps) *statsService {
	if deps.now == nil {
		deps.now = time.Now
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &statsService{
		deps:     deps,
		tr:       newTracker(),
		capCh:    make(chan captureEvent, 256),
		hyprCh:   make(chan hyprEvent, 64),
		loopStop: cancel,
		loopDone: make(chan struct{}),
	}
	s.loadState()
	go s.eventLoop(ctx)
	return s
}

func statsStatePath() string {
	dir := os.Getenv("XDG_STATE_HOME")
	if dir == "" {
		if home, err := os.UserHomeDir(); err == nil {
			dir = filepath.Join(home, ".local", "state")
		}
	}
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, "keys", "stats.json")
}

func (s *statsService) loadState() {
	if s.deps.statePath == "" {
		return
	}
	data, err := os.ReadFile(s.deps.statePath)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			slog.Warn("keys: read stats state", "err", err)
		}
		return
	}
	var p persistedStats
	if err := json.Unmarshal(data, &p); err != nil {
		slog.Warn("keys: parse stats state", "err", err)
		return
	}
	normalizeSession(&p.Current)
	if p.History == nil {
		p.History = []Session{}
	}
	for i := range p.History {
		normalizeSession(&p.History[i])
	}
	if len(p.History) > maxHistory {
		p.History = p.History[:maxHistory]
	}

	s.tr.current = p.Current
	s.tr.history = p.History
	s.tr.recordedDur = time.Duration(p.Current.ElapsedSec) * time.Second
	s.tr.mouseDur = time.Duration(math.Round(p.Current.Mouse.ActiveSec*1000)) * time.Millisecond

	// Never resume recording without user action.
	switch p.Status {
	case statusRecording, statusLocked, statusPaused:
		s.tr.status = statusPaused
	default:
		s.tr.status = statusIdle
	}
}

func (s *statsService) saveStateSnapshot(p persistedStats) {
	if s.deps.statePath == "" {
		return
	}
	dir := filepath.Dir(s.deps.statePath)
	if err := os.MkdirAll(dir, stateDirPerms); err != nil {
		slog.Warn("keys: mkdir stats state", "err", err)
		return
	}
	if err := os.Chmod(dir, stateDirPerms); err != nil {
		slog.Warn("keys: chmod stats dir", "err", err)
	}
	data, err := json.MarshalIndent(p, "", "  ")
	if err != nil {
		slog.Warn("keys: marshal stats state", "err", err)
		return
	}
	data = append(data, '\n')

	tmp, err := os.CreateTemp(dir, "stats-*.tmp")
	if err != nil {
		slog.Warn("keys: create temp stats state", "err", err)
		return
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(persistedPerms); err != nil {
		tmp.Close()
		slog.Warn("keys: chmod temp stats state", "err", err)
		return
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		slog.Warn("keys: write temp stats state", "err", err)
		return
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		slog.Warn("keys: sync temp stats state", "err", err)
		return
	}
	if err := tmp.Close(); err != nil {
		slog.Warn("keys: close temp stats state", "err", err)
		return
	}
	if err := os.Rename(tmpPath, s.deps.statePath); err != nil {
		slog.Warn("keys: rename stats state", "err", err)
		return
	}
	cleanup = false
}

func (s *statsService) persistLocked(ts time.Time) persistedStats {
	s.dirty = false
	st := s.tr.snapshot(ts)
	return persistedStats{
		Status:  st.Status,
		Current: st.Current,
		History: st.History,
	}
}

func (s *statsService) eventLoop(ctx context.Context) {
	defer close(s.loopDone)
	flushTick := time.NewTicker(flushDebounce)
	defer flushTick.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case ev := <-s.capCh:
			s.handleCaptureEvent(ev)
		case ev := <-s.hyprCh:
			s.handleHyprEvent(ev)
		case <-flushTick.C:
			var snap *persistedStats
			s.mu.Lock()
			if s.dirty && !s.closed {
				p := s.persistLocked(s.deps.now())
				snap = &p
			}
			s.mu.Unlock()
			if snap != nil {
				s.saveStateSnapshot(*snap)
			}
		}
	}
}

func (s *statsService) handleCaptureEvent(ev captureEvent) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.tr.status != statusRecording {
		return
	}
	ts := ev.At
	if ts.IsZero() {
		ts = s.deps.now()
	}
	if ev.Connected != nil {
		s.tr.setConnected(*ev.Connected, ev.Err, ts)
	}
	if ev.MouseOff {
		s.tr.handleMouseOff(ts)
		s.dirty = true
	}
	if ev.Mouse != nil {
		s.tr.handleMouseReport(*ev.Mouse, ts)
		s.dirty = true
	}
	if ev.Key != nil {
		s.tr.handleConsoleKey(*ev.Key, ts)
		s.dirty = true
	}
}

func (s *statsService) handleHyprEvent(ev hyprEvent) {
	if ev.Reload && s.deps.loadBinds != nil {
		binds := s.deps.loadBinds(s.deps.bindsLuaPath)
		s.mu.Lock()
		s.tr.setBinds(binds)
		s.mu.Unlock()
	}

	ts := ev.At
	if ts.IsZero() {
		ts = s.deps.now()
	}

	if ev.Focus {
		s.mu.Lock()
		s.tr.handleFocus(ts)
		s.mu.Unlock()
	}

	if ev.Locked != nil {
		s.applyLockState(*ev.Locked, ts)
	}
}

func (s *statsService) applyLockState(locked bool, ts time.Time) {
	var waitHID chan struct{}
	var snap *persistedStats

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	prev := s.tr.status
	s.tr.setLocked(locked, ts)
	next := s.tr.status

	if prev == statusRecording && next == statusLocked {
		waitHID = s.stopHIDLocked()
		p := s.persistLocked(ts)
		snap = &p
	} else if prev == statusLocked && next == statusRecording {
		s.startHIDLocked()
	}
	s.mu.Unlock()

	if waitHID != nil {
		<-waitHID
	}
	if snap != nil {
		s.saveStateSnapshot(*snap)
	}
}

func (s *statsService) startHIDLocked() {
	if s.deps.runHID == nil || s.hidStop != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	s.hidStop = cancel
	s.hidDone = done
	go func() {
		defer close(done)
		s.deps.runHID(ctx, func(ev captureEvent) {
			select {
			case s.capCh <- ev:
			case <-ctx.Done():
			}
		})
	}()
}

func (s *statsService) stopHIDLocked() chan struct{} {
	if s.hidStop == nil {
		return nil
	}
	s.hidStop()
	done := s.hidDone
	s.hidStop = nil
	s.hidDone = nil
	return done
}

func (s *statsService) startHyprLocked() {
	if s.deps.runHypr == nil || s.hyprStop != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	s.hyprStop = cancel
	s.hyprDone = done
	go func() {
		defer close(done)
		s.deps.runHypr(ctx, func(ev hyprEvent) {
			select {
			case s.hyprCh <- ev:
			case <-ctx.Done():
			}
		})
	}()
}

func (s *statsService) stopHyprLocked() chan struct{} {
	if s.hyprStop == nil {
		return nil
	}
	s.hyprStop()
	done := s.hyprDone
	s.hyprStop = nil
	s.hyprDone = nil
	return done
}

func (s *statsService) refreshInputs() (*Keymap, []string, string, map[string]hyprBind) {
	var vilKM *Keymap
	if s.deps.vilPath != "" {
		if km, err := loadVilKeymap(s.deps.vilPath); err == nil {
			vilKM = km
		}
	}

	var km *Keymap
	var drift []string
	var errMsg string

	if s.deps.discover != nil && s.deps.readLive != nil {
		nodes := s.deps.discover()
		liveKM, err := s.deps.readLive(nodes.vial)
		if err == nil {
			km = liveKM
			drift = liveKM.Diff(vilKM)
		} else {
			km = vilKM
			errMsg = fmt.Sprintf("live keymap read failed (using svalboard.vil): %v", err)
		}
	} else {
		km = vilKM
	}

	var binds map[string]hyprBind
	if s.deps.loadBinds != nil {
		binds = s.deps.loadBinds(s.deps.bindsLuaPath)
	}
	return km, drift, errMsg, binds
}

func (s *statsService) Start(label *string) Stats {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	s.mu.Lock()
	if s.closed {
		st := s.tr.snapshot(s.deps.now())
		s.mu.Unlock()
		return st
	}
	alreadyActive := s.tr.status == statusRecording || s.tr.status == statusLocked
	hasKeymap := s.tr.keymap != nil
	if alreadyActive && hasKeymap {
		ts := s.deps.now()
		if label != nil {
			s.tr.current.Label = trimLabel(*label)
			s.dirty = true
		}
		st := s.tr.snapshot(ts)
		s.mu.Unlock()
		return st
	}
	s.mu.Unlock()

	locked := false
	if s.deps.isLocked != nil {
		locked = s.deps.isLocked()
	}

	// refreshInputs does device and file IO, so it runs without s.mu.
	km, drift, errMsg, binds := s.refreshInputs()

	var waitHID chan struct{}
	s.mu.Lock()
	ts := s.deps.now()
	s.tr.setKeymap(km, drift, errMsg)
	s.tr.setBinds(binds)
	s.tr.start(label, locked, ts)
	s.dirty = true
	if s.tr.status == statusRecording {
		s.startHyprLocked()
		s.startHIDLocked()
	} else if s.tr.status == statusLocked {
		waitHID = s.stopHIDLocked()
		s.startHyprLocked()
	}
	st := s.tr.snapshot(ts)
	s.mu.Unlock()

	if waitHID != nil {
		<-waitHID
	}
	return st
}

func (s *statsService) Stop() Stats {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	s.mu.Lock()
	waitHID := s.stopHIDLocked()
	waitHypr := s.stopHyprLocked()
	s.mu.Unlock()

	if waitHID != nil {
		<-waitHID
	}
	if waitHypr != nil {
		<-waitHypr
	}

	s.mu.Lock()
	ts := s.deps.now()
	s.tr.stop(ts)
	p := s.persistLocked(ts)
	st := s.tr.snapshot(ts)
	s.mu.Unlock()

	s.saveStateSnapshot(p)
	return st
}

func (s *statsService) Reset(all bool) Stats {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	s.mu.Lock()
	ts := s.deps.now()
	s.tr.reset(all, ts)
	p := s.persistLocked(ts)
	st := s.tr.snapshot(ts)
	s.mu.Unlock()

	s.saveStateSnapshot(p)
	return st
}

func (s *statsService) Snapshot() Stats {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.tr.snapshot(s.deps.now())
}

func (s *statsService) Close() {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	waitHID := s.stopHIDLocked()
	waitHypr := s.stopHyprLocked()
	s.mu.Unlock()

	if waitHID != nil {
		<-waitHID
	}
	if waitHypr != nil {
		<-waitHypr
	}
	s.loopStop()
	<-s.loopDone

	s.mu.Lock()
	ts := s.deps.now()
	shouldPersist := s.dirty || s.tr.status == statusRecording || s.tr.status == statusLocked
	s.tr.stop(ts)
	var snap *persistedStats
	if shouldPersist {
		p := s.persistLocked(ts)
		snap = &p
	}
	s.mu.Unlock()

	if snap != nil {
		s.saveStateSnapshot(*snap)
	}
}

func (s *statsService) registerRoutes(mux *http.ServeMux, listenAddr string) {
	guard := func(h http.HandlerFunc) http.Handler {
		return loopbackGuard(listenAddr, h)
	}
	mux.Handle("GET /api/stats", guard(s.handleGet))
	mux.Handle("POST /api/stats/start", guard(s.handleStart))
	mux.Handle("POST /api/stats/stop", guard(s.handleStop))
	mux.Handle("POST /api/stats/reset", guard(s.handleReset))
}

func (s *statsService) handleGet(w http.ResponseWriter, r *http.Request) {
	st := s.Snapshot()
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.Query().Get("v") == st.Version {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	writeStatsJSON(w, st)
}

func (s *statsService) handleStart(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Label *string `json:"label"`
	}
	if err := decodeOptionalJSON(w, r, &req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	st := s.Start(req.Label)
	writeStatsJSON(w, st)
}

func (s *statsService) handleStop(w http.ResponseWriter, r *http.Request) {
	if err := decodeOptionalJSON(w, r, &struct{}{}); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	st := s.Stop()
	writeStatsJSON(w, st)
}

func (s *statsService) handleReset(w http.ResponseWriter, r *http.Request) {
	var req struct {
		All bool `json:"all"`
	}
	if err := decodeOptionalJSON(w, r, &req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	st := s.Reset(req.All)
	writeStatsJSON(w, st)
}

func decodeOptionalJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	if r.Body == nil {
		return nil
	}
	body := http.MaxBytesReader(w, r.Body, statsBodyCap)
	dec := json.NewDecoder(body)
	if err := dec.Decode(dst); err != nil {
		if errors.Is(err, io.EOF) {
			return nil
		}
		return err
	}
	return nil
}

func writeStatsJSON(w http.ResponseWriter, st Stats) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(st); err != nil {
		slog.Warn("keys: write stats", "err", err)
	}
}

func loopbackGuard(listenAddr string, next http.Handler) http.Handler {
	_, port, err := net.SplitHostPort(listenAddr)
	if err != nil {
		port = "42070"
	}
	allowedHost := func(h string) bool {
		host, p, err := net.SplitHostPort(h)
		if err != nil {
			if port != "80" {
				return false
			}
			host, p = h, "80"
		}
		if p != port {
			return false
		}
		switch strings.ToLower(host) {
		case "127.0.0.1", "localhost", "::1":
			return true
		default:
			return false
		}
	}
	allowedOrigin := func(o string) bool {
		rest, ok := strings.CutPrefix(o, "http://")
		if !ok {
			return false
		}
		return allowedHost(rest)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if !allowedHost(r.Host) {
			http.Error(w, "forbidden host", http.StatusForbidden)
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" && !allowedOrigin(origin) {
			http.Error(w, "forbidden origin", http.StatusForbidden)
			return
		}
		if sfs := r.Header.Get("Sec-Fetch-Site"); sfs != "" && sfs != "same-origin" && sfs != "none" {
			http.Error(w, "forbidden cross-site request", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}
