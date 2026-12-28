package daemon

import (
	"bufio"
	"errors"
	"io"
	"net"
	"os"
	"syscall"
	"time"
)

var errOutputClosed = errors.New("output closed")

// Client dials a daemon's Unix socket for one-shot or streaming commands.
type Client struct {
	SocketPath string
}

func NewClient(socketPath string) *Client {
	return &Client{SocketPath: socketPath}
}

// Send writes command, closes the write side to mark its end, and returns the response.
// It reads until the daemon closes the connection (15s read deadline); an empty response is an error.
func (c *Client) Send(command string) (string, error) {
	return c.SendTimeout(command, 15*time.Second)
}

func (c *Client) SendTimeout(command string, timeout time.Duration) (string, error) {
	conn, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: c.SocketPath, Net: "unix"})
	if err != nil {
		return "", err
	}
	defer conn.Close()

	if _, err := conn.Write([]byte(command)); err != nil {
		return "", err
	}
	if err := conn.CloseWrite(); err != nil {
		return "", err
	}

	if timeout > 0 {
		if err := conn.SetDeadline(time.Now().Add(timeout)); err != nil {
			return "", err
		}
	}
	resp, err := io.ReadAll(conn)
	if err != nil {
		return "", err
	}
	if len(resp) == 0 {
		return "", io.EOF
	}

	return string(resp), nil
}

// StreamReconnect streams a subscription command, reconnecting when the daemon restarts.
func (c *Client) StreamReconnect(command string) error {
	for {
		err := c.streamOnce(command)
		if errors.Is(err, errOutputClosed) {
			return nil
		}
		time.Sleep(250 * time.Millisecond)
	}
}

func (c *Client) streamOnce(command string) error {
	conn, err := net.Dial("unix", c.SocketPath)
	if err != nil {
		return err
	}
	defer conn.Close()

	if _, err := conn.Write([]byte(command)); err != nil {
		return err
	}

	reader := bufio.NewReader(conn)
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			if err == io.EOF {
				return nil
			}
			return err
		}
		if _, err := os.Stdout.WriteString(line); err != nil {
			if errors.Is(err, syscall.EPIPE) {
				return errOutputClosed
			}
			return err
		}
	}
}

// IsRunning returns true when the daemon answers "ping" with "pong".
func (c *Client) IsRunning() bool {
	conn, err := net.Dial("unix", c.SocketPath)
	if err != nil {
		return false
	}
	defer conn.Close()

	if err := conn.SetDeadline(time.Now().Add(2 * time.Second)); err != nil {
		return false
	}
	if _, err := conn.Write([]byte("ping")); err != nil {
		return false
	}
	buf := make([]byte, 64)
	n, err := conn.Read(buf)
	if err != nil {
		return false
	}
	return string(buf[:n]) == "pong"
}
