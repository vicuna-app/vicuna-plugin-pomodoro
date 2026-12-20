# Pomodoro Timer for Vicuna

A Pomofocus-style Pomodoro timer panel for Vicuna's sidebar with customizable durations, persistent global state, a gentle synthesized completion chime, and a stopwatch with live time in the tab title.

## Install

1. Open Vicuna **Settings → Plugins → Explore** and install **Pomodoro Timer**, or paste `vicuna-app/vicuna-plugin-pomodoro` into the custom plugin source box.
2. Open the **Pomodoro** tab in the sidebar.

## Features

- **Three countdowns**: Pomodoro (25 min), Short Break (5 min), and Long Break (15 min), each with a subtle mode-tinted accent that adapts to Vicuna's light and dark themes.
- **Stopwatch** starts at 00:00. Pause and resume, or reset to zero. Switching modes resets the timer.
- **Customizable settings**: Adjust durations, long break interval (default every 4 pomodoros), auto-start breaks/pomodoros, and completion chime.
- **Global & drift-free**: State is stored globally (not per-workspace), so switching workspaces never interrupts or resets your timer. Running timers use wall-clock timestamps to stay accurate in background tabs and across reloads.
- **Gentle Web Audio chime**: Synthesized bell tone with a built-in **Test** button and zero external audio files or network requests.
- **Live tab title**: Shows `MM:SS - Time to focus!` or `MM:SS - Time for a break!` during countdowns and `MM:SS - Stopwatch` in stopwatch mode.

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `Space` | Start / Pause timer |
| `R` | Reset current timer |
| `Escape` | Close Settings drawer |

## Work mode and MCP

Approve the bundled server in Vicuna's plugin settings, then enable **pomodoro-timer** in the Work session's MCP menu. The panel works without MCP consent. No API key, extra runtime, or listening port is required.

All enabled sessions control the same timer. An open panel checks for changes once a second. You can close the panel and still use the tools. Elapsed time and countdown deadlines use wall-clock timestamps. Chimes and automatic starts require an open panel. When a closed timer expires, the next phase waits for you to start it.

| Tool | What it does |
| --- | --- |
| `timer_status` | Read the mode, running state, remaining or elapsed seconds, today's completed count, and settings. |
| `timer_set` | Select `pomodoro`, `short_break`, `long_break`, or `stopwatch`. Add `start: true` to start immediately. Optional `seconds` overrides one countdown for 1–10,800 seconds. |
| `timer_control` | Use `start` to start or resume, `pause`, `reset`, `skip`, or `reset_count`. Reset restores the configured duration or zeroes the stopwatch. Skip moves to the next phase without credit. |
| `timer_settings` | Update focus and break lengths, long break interval, auto-start options, or chime preference. |

Try asking “Start a 12-minute focus timer”, “How much time is left?”, or “Switch to Stopwatch and start it”.

## Build and test

Run `./build.sh` with Go 1.24 or newer to build all five platform assets, or pass a single platform such as `./build.sh linux-x86_64`. Then run `node --test test/*.mjs` with Node 22 or newer. The integration test uses the native binary in a temporary plugin directory.

For a local install, select the built plugin directory. For GitHub releases, attach all five binaries named in the manifest alongside `vicuna-plugin.json`, `pomodoro.html`, and `pomodoro.svg`.
