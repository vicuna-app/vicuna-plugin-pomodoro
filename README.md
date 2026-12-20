# Pomodoro Timer for Vicuna

A Pomofocus-style Pomodoro timer panel for Vicuna's sidebar with customizable durations, persistent global state, a gentle synthesized completion chime, and a Countup stopwatch with live time in the tab title.

## Install

1. Open Vicuna **Settings → Plugins → Explore** and install **Pomodoro Timer**, or paste `vicuna-app/vicuna-plugin-pomodoro` into the custom plugin source box.
2. Open the **Pomodoro** tab in the sidebar.

## Features

- **Three countdowns**: Pomodoro (25 min), Short Break (5 min), and Long Break (15 min), each with a subtle mode-tinted accent that adapts to Vicuna's light and dark themes.
- **Countup** works as a stopwatch. Start at 00:00, pause and resume, or reset to zero. Switching modes resets the timer.
- **Customizable settings**: Adjust durations, long break interval (default every 4 pomodoros), auto-start breaks/pomodoros, and completion chime.
- **Global & drift-free**: State is stored globally (not per-workspace), so switching workspaces never interrupts or resets your timer. Running timers use wall-clock timestamps to stay accurate in background tabs and across reloads.
- **Gentle Web Audio chime**: Synthesized bell tone with a built-in **Test** button and zero external audio files or network requests.
- **Live tab title**: Shows `MM:SS - Time to focus!` or `MM:SS - Time for a break!` during countdowns and `MM:SS - Countup` in stopwatch mode.

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `Space` | Start / Pause timer |
| `R` | Reset current timer |
| `Escape` | Close Settings drawer |
