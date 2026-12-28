// Package daemon provides Unix-socket request/response and pub/sub primitives for local daemons.
package daemon

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
)

// openLimit is the longest command, in bytes, a client may send while keeping its side open, as OpenCode does.
const openLimit = 4096

const longTimeout = 2 * time.Second

type CommandHandler func(command string) string

// SubscribeHandler is called on new subscriptions to push initial state.
type SubscribeHandler func(sub *Subscriber, topics []string)

// Server owns a Unix socket, routing commands to a Handler and dispatching events via Subs.
type Server struct {
	SocketPath   string
	Subs         *SubscriptionManager
	Handler      CommandHandler
	OnSubscribe  SubscribeHandler
	done         chan struct{}
	listener     net.Listener
	pending      sync.WaitGroup
	shutdownOnce sync.Once
}

func NewServer(socketPath string, handler CommandHandler) *Server {
	return &Server{
		SocketPath: socketPath,
		Subs:       NewSubscriptionManager(),
		Handler:    handler,
		done:       make(chan struct{}),
	}
}

func (s *Server) Start() error {
	if s.listener == nil {
		if err := os.Remove(s.SocketPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("remove stale socket: %w", err)
		}
		if err := s.Bind(nil); err != nil {
			return err
		}
	}
	s.pending.Go(s.acceptLoop)
	return nil
}

func (s *Server) Bind(inherited *os.File) error {
	if inherited != nil {
		listener, err := net.FileListener(inherited)
		if err != nil {
			return fmt.Errorf("inherit listener: %w", err)
		}
		s.listener = listener
		return nil
	}

	listener, err := net.Listen("unix", s.SocketPath)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", s.SocketPath, err)
	}
	if err := os.Chmod(s.SocketPath, 0o600); err != nil {
		listener.Close()
		return fmt.Errorf("chmod socket: %w", err)
	}
	s.listener = listener
	return nil
}

// Shutdown closes the listener and removes only a socket we created.
func (s *Server) Shutdown() {
	s.shutdownOnce.Do(func() {
		close(s.done)
		if s.listener != nil {
			_ = s.listener.Close()
		}
	})
}

func (s *Server) Drain(timeout time.Duration) {
	s.Shutdown()
	done := make(chan struct{})
	go func() {
		s.pending.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(timeout):
		fmt.Fprintln(os.Stderr, "timed out draining daemon commands")
	}
}

// Done returns a channel that closes when Shutdown is called.
func (s *Server) Done() <-chan struct{} {
	return s.done
}

// WaitForSignal blocks until SIGINT or SIGTERM and returns the signal received.
func (s *Server) WaitForSignal() os.Signal {
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(sigCh)
	return <-sigCh
}

func (s *Server) acceptLoop() {
	for {
		conn, err := s.listener.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			select {
			case <-s.done:
				return
			default:
				fmt.Fprintf(os.Stderr, "accept error: %v\n", err)
				continue
			}
		}
		s.pending.Add(1)
		go s.handleClient(conn)
	}
}

func (s *Server) handleClient(conn net.Conn) {
	command, err := readCommand(conn)
	if err != nil {
		if errors.Is(err, os.ErrDeadlineExceeded) {
			fmt.Fprintf(conn, "error: command over %d bytes never ended", openLimit)
		}
		conn.Close()
		s.pending.Done()
		return
	}

	if strings.HasPrefix(command, "subscribe") {
		s.pending.Done()
		topics := ParseSubscribeCommand(command)
		s.Subs.Subscribe(conn, topics, func(sub *Subscriber) {
			if s.OnSubscribe != nil {
				s.OnSubscribe(sub, topics)
			}
		})
		buf := make([]byte, 1)
		conn.Read(buf) // block until client disconnects (EOF)
		s.Subs.Unsubscribe(conn)
		conn.Close()
		return
	}

	response := s.Handler(command)
	conn.Write([]byte(response))
	conn.Close()
	s.pending.Done()
}

// readCommand returns a command of up to openLimit bytes at once.
// A longer one ends when the client closes its write side, and is an error if that takes over longTimeout.
func readCommand(conn net.Conn) (string, error) {
	buf := make([]byte, openLimit+1)
	n, err := conn.Read(buf)
	if err != nil {
		return "", err
	}
	command := string(buf[:n])
	if n > openLimit {
		if err := conn.SetReadDeadline(time.Now().Add(longTimeout)); err != nil {
			return "", err
		}
		rest, err := io.ReadAll(conn)
		if err != nil {
			return "", err
		}
		command += string(rest)
	}
	return strings.TrimSpace(command), nil
}
