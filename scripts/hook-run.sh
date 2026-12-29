#!/bin/sh
# Runs a step of a git hook in the project's lane when this machine has one, and here when it has not.
set -e

if ! command -v lane >/dev/null 2>&1; then
  exec "$@"
fi

if [ ! -f .lane/lane.json ]; then
  echo "the lane is not up: lane up" >&2
  exit 1
fi

exec lane exec -- "$@"
