package main

import (
	"bufio"
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

//go:embed browser.html
var pageHTML []byte

type page struct {
	server  *http.Server
	url     string
	cancel  context.CancelFunc
	done    chan error
	expires time.Time
}

var pages = map[bool]*page{}

func (p *page) stop() {
	p.server.Close()
	p.cancel()
}
func stopPages() {
	for _, p := range pages {
		p.stop()
	}
}

func startPage(path string, local bool) (object, error) {
	if p := pages[local]; p != nil {
		select {
		case <-p.done:
		default:
			if time.Now().Before(p.expires) {
				return object{"url": p.url}, nil
			}
		}
		p.stop()
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	key := make([]byte, 24)
	rand.Read(key)
	route := "/" + hex.EncodeToString(key) + "/"
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Hour)
	p := &page{server: &http.Server{Handler: timerHandler(path, route), ReadTimeout: 5 * time.Second, WriteTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second}, cancel: cancel, done: make(chan error, 1), expires: time.Now().Add(2 * time.Hour)}
	go p.server.Serve(ln)
	go func() { <-ctx.Done(); p.server.Close() }()
	base := "http://" + ln.Addr().String()
	if !local {
		base, err = serveTailnet(ctx, base, p.done)
		if err != nil {
			p.stop()
			return nil, err
		}
	}
	p.url = base + route
	pages[local] = p
	return object{"url": p.url}, nil
}

func timerHandler(path, route string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
		if r.URL.Path == route && r.Method == "GET" {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Write(pageHTML)
			return
		}
		if r.URL.Path != route+"timer" || r.Method != "POST" || r.Header.Get("X-Pomodoro") != "1" {
			http.NotFound(w, r)
			return
		}
		var req struct {
			Action string
			Mode   string
		}
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 512)).Decode(&req) != nil {
			http.Error(w, "invalid request", 400)
			return
		}
		name, args := "timer_status", object{}
		if req.Mode != "" {
			name, args = "timer_set", object{"mode": req.Mode}
		} else if req.Action != "" {
			name, args = "timer_control", object{"action": req.Action}
		}
		value, err := call(path, name, args, time.Now())
		if err != nil {
			http.Error(w, err.Error(), 409)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(value)
	})
}

func tailscale(ctx context.Context, args ...string) *exec.Cmd {
	bin, err := exec.LookPath("tailscale")
	if err != nil {
		for _, root := range []string{"", "/run/host"} {
			for _, spot := range []string{"/opt/tailscale/tailscale", "/usr/bin/tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"} {
				if _, err := os.Stat(root + spot); err == nil {
					bin = root + spot
					break
				}
			}
			if bin != "" {
				break
			}
		}
	}
	if _, err := os.Stat("/run/tailscale/tailscaled.sock"); err != nil {
		if _, err := os.Stat("/run/host/run/tailscale/tailscaled.sock"); err == nil {
			args = append([]string{"--socket=/run/host/run/tailscale/tailscaled.sock"}, args...)
		}
	}
	return exec.CommandContext(ctx, bin, args...)
}

// Foreground Serve owns a temporary mapping. Never replace an existing listener.
func serveTailnet(ctx context.Context, target string, done chan error) (string, error) {
	check, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	raw, err := tailscale(check, "serve", "status", "--json").Output()
	if err != nil {
		return "", fmt.Errorf("Tailscale Serve unavailable. Check the host CLI and permissions (%v)", err)
	}
	var status struct{ TCP map[string]json.RawMessage }
	if json.Unmarshal(raw, &status) != nil {
		return "", errors.New("cannot read Tailscale Serve status")
	}
	port := ""
	for i := 17431; i < 17441; i++ {
		if !strings.Contains(string(raw), fmt.Sprint(i)) {
			port = fmt.Sprint(i)
			break
		}
	}
	if port == "" {
		return "", errors.New("no free timer HTTPS port")
	}
	cmd := tailscale(ctx, "serve", "--https="+port, target)
	out, err := cmd.StdoutPipe()
	if err != nil {
		return "", err
	}
	cmd.Stderr = cmd.Stdout
	if err = cmd.Start(); err != nil {
		return "", err
	}
	ready := make(chan string, 1)
	go func() {
		scanner := bufio.NewScanner(out)
		pattern := regexp.MustCompile("https://[a-zA-Z0-9.-]+[.]ts[.]net:" + port + "\\b")
		var last string
		for scanner.Scan() {
			last = scanner.Text()
			if u := pattern.FindString(last); u != "" {
				select {
				case ready <- u:
				default:
				}
			}
		}
		err := cmd.Wait()
		done <- fmt.Errorf("Tailscale Serve stopped (%v) %s", err, last)
	}()
	select {
	case u := <-ready:
		return u, nil
	case err := <-done:
		return "", err
	case <-time.After(10 * time.Second):
		return "", errors.New("Tailscale Serve timed out. Check Serve is enabled on the host")
	}
}
