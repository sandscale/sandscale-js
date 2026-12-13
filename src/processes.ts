// Copyright 2026 Neural Inverse
// SPDX-License-Identifier: Apache-2.0

// The shell scripts behind background processes (`sandboxes.startProcess` and friends). They run
// through the exec route, so they work on every image that has `sh` (BusyBox included). The remote
// MCP's `sandbox_process` runs the same text (a test keeps the copies identical).

export const PROCESS_START_SCRIPT = "set -u; d=/tmp/.ws-procs/$1; mkdir -p \"$d\" || exit 1\nif [ -n \"$2\" ]; then cd \"$2\" || { echo \"cannot enter $2\" >&2; exit 1; }; fi\nprintf '%s' \"$3\" > \"$d/cmd\"; rm -f \"$d/exit\" \"$d/pid\"\nS=; command -v setsid >/dev/null 2>&1 && S=setsid\n( $S sh -c 'echo $$ > \"$1\"; command -v bash >/dev/null 2>&1 && exec bash -lc \"$2\"; exec sh -c \"$2\"' sh \"$d/pid\" \"$3\" > \"$d/log\" 2>&1 < /dev/null; echo $? > \"$d/exit\" ) > /dev/null 2>&1 &\ni=0; while [ ! -s \"$d/pid\" ] && [ \"$i\" -lt 30 ]; do i=$((i+1)); sleep 1; done\ncat \"$d/pid\"";

export const PROCESS_LIST_SCRIPT = "echo \"now $(date +%s)\"\nfor d in /tmp/.ws-procs/*/; do [ -d \"$d\" ] || continue; d=${d%/}; id=${d##*/}\npid=$(cat \"$d/pid\" 2>/dev/null); code=; end=\nif [ -f \"$d/exit\" ]; then st=exited; code=$(cat \"$d/exit\"); end=$(stat -c %Y \"$d/exit\" 2>/dev/null)\nelif [ -n \"$pid\" ] && kill -0 \"$pid\" 2>/dev/null; then st=running\nelse st=lost; fi\nprintf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' \"$id\" \"$st\" \"$code\" \"$pid\" \"$(head -c 120 \"$d/cmd\" 2>/dev/null | tr '\\n\\t' '  ')\" \\\n  \"$(stat -c %Y \"$d/cmd\" 2>/dev/null)\" \"$end\" \"$(wc -c < \"$d/log\" 2>/dev/null | tr -d ' ')\" \"$(tail -n 1 \"$d/log\" 2>/dev/null | head -c 160 | tr '\\t\\r\\n' '   ')\"\ndone";

export const PROCESS_LOGS_SCRIPT = "d=/tmp/.ws-procs/$1; f=$d/log; [ -f \"$f\" ] || { echo \"no process $1\" >&2; exit 2; }\nwc -c < \"$f\"\npid=$(cat \"$d/pid\" 2>/dev/null)\nif [ -f \"$d/exit\" ]; then echo \"exited $(cat \"$d/exit\")\"; elif [ -n \"$pid\" ] && kill -0 \"$pid\" 2>/dev/null; then echo running; else echo lost; fi\nif [ \"$2\" -ge 0 ]; then tail -c +\"$(($2 + 1))\" \"$f\" | head -c \"$3\"; else tail -c \"$3\" \"$f\"; fi";

export const PROCESS_KILL_SCRIPT = "d=/tmp/.ws-procs/$1; [ -d \"$d\" ] || { echo \"no process $1\" >&2; exit 2; }\npid=$(cat \"$d/pid\" 2>/dev/null); [ -n \"$pid\" ] || { echo \"not started\" >&2; exit 2; }\nkill -s \"$2\" -- \"-$pid\" 2>/dev/null || kill -s \"$2\" \"$pid\" 2>/dev/null || { echo \"not running\"; exit 0; }\necho signalled";

export const PROCESS_WAIT_PORT_SCRIPT = "hex=$(printf '%04X' \"$1\"); i=0\nwhile [ \"$i\" -lt \"$2\" ]; do\n  if grep -qi \":$hex [0-9A-F:]* 0A \" /proc/net/tcp /proc/net/tcp6 2>/dev/null; then echo ready; exit 0; fi\n  i=$((i+1)); sleep 1\ndone\necho timeout; exit 1";
