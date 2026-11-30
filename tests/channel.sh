#!/usr/bin/env bash
# The delivery channel, end to end: a real child process, a real parent session, and a fake model.
# Needs `pi` on PATH (or PI_BIN); it does not need tmux.
set -u

ROOT=$(cd "$(dirname "$0")/.." && pwd)
FAILS=0

ok() { echo "ok   $1"; }
fail() {
	echo "FAIL $1"
	FAILS=$((FAILS + 1))
}

if ! command -v "${PI_BIN:-pi}" >/dev/null 2>&1; then
	echo "skip channel (no pi on PATH; set PI_BIN)"
	exit 0
fi

for test in c12-endings c13-signals c14-stopchildren; do
	if node "$ROOT/tests/channel/$test.mjs"; then
		ok "$test"
	else
		fail "$test"
	fi
done

if [ "$FAILS" -eq 0 ]; then
	echo "PASS channel"
else
	echo "FAIL channel ($FAILS)"
	exit 1
fi
