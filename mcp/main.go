// The server is installed in pomodoro/bin, beside the panel's data.json.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

type object = map[string]any
type State struct {
	Mode      string `json:"mode"`
	Running   bool   `json:"running"`
	End       int64  `json:"endAt,omitempty"`
	Started   int64  `json:"startedAt,omitempty"`
	Elapsed   int64  `json:"elapsedMs"`
	Remaining int64  `json:"remainingSec"`
	Duration  int64  `json:"durationSec,omitempty"`
	Count     int    `json:"completedCount"`
	Day       string `json:"dateKey"`
	Revision  string `json:"revision"`
}

var modes = map[string]string{"pomodoro": "pomodoro", "short_break": "short", "long_break": "long", "stopwatch": "countup"}
var durations = map[string]string{"pomodoro": "pomodoroMin", "short": "shortBreakMin", "long": "longBreakMin"}

func integer(max int) object { return object{"type": "integer", "minimum": 1, "maximum": max} }

var boolean = object{"type": "boolean"}
var settingsSchema = object{"pomodoroMin": integer(180), "shortBreakMin": integer(60), "longBreakMin": integer(90), "longBreakInterval": integer(12), "autoStartBreaks": boolean, "autoStartPomodoros": boolean, "chimeEnabled": boolean}

func tool(name, description string, props object, required ...string) object {
	schema := object{"type": "object", "properties": props, "additionalProperties": false}
	if len(required) > 0 {
		schema["required"] = required
	}
	return object{"name": name, "description": description, "inputSchema": schema}
}

var tools = []object{
	tool("timer_browser", "Start a private timer page via Tailscale Serve, or loopback only with local=true. Only on explicit request. Keep the returned control link private.", object{"local": boolean}),
	tool("timer_status", "Read mode, running state, remaining or elapsed seconds, today's count and settings.", object{}),
	tool("timer_set", "Reset to a mode. Optional one-off countdown in seconds. Starts paused unless start is true. Stopwatch starts at zero.", object{"mode": object{"type": "string", "enum": []string{"pomodoro", "short_break", "long_break", "stopwatch"}}, "seconds": integer(10800), "start": boolean}, "mode"),
	tool("timer_control", "Start or resume, pause, reset to the configured duration, skip a countdown without credit, or clear today's count.", object{"action": object{"type": "string", "enum": []string{"start", "pause", "reset", "skip", "reset_count"}}}, "action"),
	tool("timer_settings", "Change only the specified persistent settings. Durations are in minutes. Running timers keep their deadline.", settingsSchema),
}

func (s *State) reset(mode string, cfg object) {
	s.Mode = mode
	s.Running = false
	s.Started, s.End, s.Elapsed, s.Duration, s.Remaining = 0, 0, 0, 0, 0
	if key := durations[mode]; key != "" {
		s.Remaining = int64(cfg[key].(float64)) * 60
	}
}
func (s *State) next(cfg object, natural bool) {
	next := "pomodoro"
	if s.Mode == "pomodoro" {
		next = "short"
		if natural {
			s.Count++
			if s.Count%int(cfg["longBreakInterval"].(float64)) == 0 {
				next = "long"
			}
		}
	}
	s.reset(next, cfg)
}
func validate(args object, schema object) error {
	for k, v := range args {
		rule, ok := schema[k].(object)
		if !ok {
			return fmt.Errorf("unknown parameter %s", k)
		}
		switch rule["type"] {
		case "boolean":
			if _, ok := v.(bool); !ok {
				return fmt.Errorf("%s must be boolean", k)
			}
		case "integer":
			n, ok := v.(float64)
			if !ok || n < 1 || n > float64(rule["maximum"].(int)) || float64(int(n)) != n {
				return fmt.Errorf("%s must be an integer from 1 to %v", k, rule["maximum"])
			}
		case "string":
			found := false
			for _, choice := range rule["enum"].([]string) {
				if choice == v {
					found = true
				}
			}
			if !found {
				return fmt.Errorf("invalid %s", k)
			}
		}
	}
	return nil
}
func call(path, name string, args object, now time.Time) (object, error) {
	var schema object
	for _, t := range tools {
		if t["name"] == name {
			schema = t["inputSchema"].(object)
		}
	}
	if schema == nil {
		return nil, errors.New("unknown tool")
	}
	if err := validate(args, schema["properties"].(object)); err != nil {
		return nil, err
	}
	if keys, ok := schema["required"].([]string); ok {
		for _, k := range keys {
			if args[k] == nil {
				return nil, fmt.Errorf("missing %s", k)
			}
		}
	}
	// Serialize independent Work sessions. Vicuna replaces the file atomically.
	if name != "timer_status" {
		lock := path + ".mcp-lock"
		if info, err := os.Stat(lock); err == nil && time.Since(info.ModTime()) > time.Minute {
			// Recover an empty lock directory left by an interrupted server.
			os.Remove(lock)
		}
		if err := os.Mkdir(lock, 0700); err != nil {
			return nil, errors.New("timer busy or unavailable, retry")
		}
		defer os.Remove(lock)
	}
	raw, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	store := map[string]json.RawMessage{}
	if err == nil && (json.Unmarshal(raw, &store) != nil || store == nil) {
		return nil, errors.New("invalid plugin storage")
	}
	cfg := object{"pomodoroMin": 25.0, "shortBreakMin": 5.0, "longBreakMin": 15.0, "longBreakInterval": 4.0, "autoStartBreaks": false, "autoStartPomodoros": false, "chimeEnabled": true}
	if v, ok := store["settings"]; ok {
		if json.Unmarshal(v, &cfg) != nil || cfg == nil || validate(cfg, settingsSchema) != nil {
			return nil, errors.New("invalid saved settings")
		}
	}
	s := State{}
	s.reset("pomodoro", cfg)
	if v, ok := store["state"]; ok {
		if json.Unmarshal(v, &s) != nil || (durations[s.Mode] == "" && s.Mode != "countup") {
			return nil, errors.New("invalid saved state")
		}
	}
	day := now.Format("2006-01-02")
	if s.Day != day {
		s.Day = day
		s.Count = 0
	}
	ms := now.UnixMilli()
	if s.Running {
		if s.Mode == "countup" {
			s.Elapsed = max(0, ms-s.Started)
		} else if s.End > ms {
			s.Remaining = (s.End - ms + 999) / 1000
		} else {
			s.next(cfg, true)
		}
	}
	action := args["action"]
	switch name {
	case "timer_set":
		s.reset(modes[args["mode"].(string)], cfg)
		if sec, ok := args["seconds"].(float64); ok {
			if s.Mode == "countup" {
				return nil, errors.New("stopwatch has no duration")
			}
			s.Duration = int64(sec)
			s.Remaining = s.Duration
		}
		if args["start"] == true {
			action = "start"
		}
	case "timer_settings":
		if len(args) == 0 {
			return nil, errors.New("provide at least one setting")
		}
		key := durations[s.Mode]
		old := cfg[key]
		for k, v := range args {
			cfg[k] = v
		}
		if !s.Running && cfg[key] != old {
			s.reset(s.Mode, cfg)
		}
		store["settings"], _ = json.Marshal(cfg)
	}
	switch action {
	case "start":
		if !s.Running {
			s.Running = true
			if s.Mode == "countup" {
				s.Started = ms - s.Elapsed
			} else {
				s.End = ms + s.Remaining*1000
			}
		}
	case "pause":
		s.Running = false
		s.Started = 0
		s.End = 0
	case "reset":
		s.reset(s.Mode, cfg)
	case "skip":
		if s.Mode == "countup" {
			return nil, errors.New("cannot skip stopwatch")
		}
		s.next(cfg, false)
	case "reset_count":
		s.Count = 0
	}
	if name != "timer_status" {
		s.Revision = fmt.Sprint(now.UnixNano())
		store["state"], _ = json.Marshal(s)
		data, err := json.Marshal(store)
		if err != nil {
			return nil, err
		}
		tmp, err := os.CreateTemp(filepath.Dir(path), ".timer-*")
		if err != nil {
			return nil, err
		}
		defer os.Remove(tmp.Name())
		_, err = tmp.Write(data)
		closeErr := tmp.Close()
		if err != nil {
			return nil, err
		}
		if closeErr != nil {
			return nil, closeErr
		}
		current, err := os.ReadFile(path)
		if (err != nil && !os.IsNotExist(err)) || string(current) != string(raw) {
			return nil, errors.New("panel changed timer, retry")
		}
		if err = os.Rename(tmp.Name(), path); err != nil {
			return nil, err
		}
	}
	result := object{"running": s.Running, "completedToday": s.Count, "settings": cfg}
	for public, internal := range modes {
		if internal == s.Mode {
			result["mode"] = public
		}
	}
	if s.Mode == "countup" {
		result["elapsedSeconds"] = float64(s.Elapsed) / 1000
	} else {
		result["remainingSeconds"] = s.Remaining
	}
	return result, nil
}

type request struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params struct {
		Name            string
		Arguments       object
		ProtocolVersion string
	}
}

func main() {
	exe, err := os.Executable()
	if err != nil {
		panic(err)
	}
	if filepath.Base(filepath.Dir(exe)) != "bin" {
		fmt.Fprintln(os.Stderr, "Run the installed Pomodoro server from the plugin bin directory")
		return
	}
	path := filepath.Join(filepath.Dir(filepath.Dir(exe)), "data.json")
	defer stopPages()
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(nil, 1024*1024)
	out := json.NewEncoder(os.Stdout)
	for in.Scan() {
		var r request
		if json.Unmarshal(in.Bytes(), &r) != nil {
			out.Encode(object{"jsonrpc": "2.0", "id": nil, "error": object{"code": -32700, "message": "Invalid request"}})
			continue
		}
		if r.ID == nil {
			continue
		}
		response := object{"jsonrpc": "2.0", "id": r.ID}
		switch r.Method {
		case "initialize":
			version := r.Params.ProtocolVersion
			switch version {
			case "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25":
			default:
				version = "2025-06-18"
			}
			response["result"] = object{"protocolVersion": version, "capabilities": object{"tools": object{}}, "serverInfo": object{"name": "pomodoro-timer", "version": "0.4.0"}}
		case "ping":
			response["result"] = object{}
		case "tools/list":
			response["result"] = object{"tools": tools}
		case "tools/call":
			var value object
			var err error
			if r.Params.Name == "timer_browser" {
				if err = validate(r.Params.Arguments, object{"local": boolean}); err == nil {
					value, err = startPage(path, r.Params.Arguments["local"] == true)
				}
			} else {
				value, err = call(path, r.Params.Name, r.Params.Arguments, time.Now())
			}
			data, _ := json.Marshal(value)
			text := string(data)
			if err != nil {
				text = err.Error()
			}
			response["result"] = object{"isError": err != nil, "content": []object{{"type": "text", "text": text}}}
		default:
			response["error"] = object{"code": -32601, "message": "Method not found"}
		}
		out.Encode(response)
	}
}
