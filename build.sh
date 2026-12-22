#!/bin/sh
# Build the release assets named by vicuna-plugin.json, or just one platform.
set -eu
cd "$(dirname "$0")"
export CGO_ENABLED=0
for target in linux-x86_64 linux-aarch64 macos-x86_64 macos-aarch64 windows-x86_64; do
  if [ -n "${1:-}" ] && [ "$1" != "$target" ]; then continue; fi
  suffix=
  case "$target" in
    macos-*) export GOOS=darwin ;;
    windows-*) export GOOS=windows; suffix=.exe ;;
    linux-*) export GOOS=linux ;;
  esac
  case "$target" in
    *-aarch64) export GOARCH=arm64 ;;
    *-x86_64) export GOARCH=amd64 ;;
  esac
  echo "Building $target"
  go build -trimpath -ldflags="-s -w" -o "pomodoro-$target$suffix" ./mcp/main.go ./mcp/browser.go
done
