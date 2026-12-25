#!/usr/bin/env bash
# Fails when upstream Dockwatch has an API route or a scheduled job that is not
# in known.txt, so that a new one is looked at instead of missed.
# Usage: completeness.sh <directory with a checkout of upstream>
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
PUBLIC="${1:?usage: completeness.sh <upstream-dir>}/root/app/www/public"

# "GET docker/container/inspect" for each route of one endpoints.php. "ANY" is a
# path that does not look at the method. What cannot be read is printed as such,
# and so fails too.
routes() {
    awk -v route="$1" '
        function flush(    i) {
            if (!found) for (i = 1; i <= count; i++) print "ANY " route "/" paths[i]
        }
        /^    case / {
            # Cases on lines next to each other share what follows
            if (NR != last + 1) { flush(); count = 0; found = 0 }
            last = NR
            if (!match($0, /\047[^\047]+\047/)) { print "UNREADABLE " route ": " $0; next }
            paths[++count] = substr($0, RSTART + 1, RLENGTH - 2)
            total++
            next
        }
        /^ +case / {
            method = /\$IS_GET/ ? "GET" : /\$IS_POST/ ? "POST" : ""
            if (method == "" || !count || /\|\||!=|\(/) { print "UNREADABLE " route ": " $0; next }
            rest = $0; suffix = ""
            while (match(rest, /== *\047[^\047]+\047/)) {
                word = substr(rest, RSTART, RLENGTH)
                gsub(/^== *\047|\047$/, "", word)
                suffix = suffix "/" word
                rest = substr(rest, RSTART + RLENGTH)
            }
            found = 1
            for (i = 1; i <= count; i++) print method " " route "/" paths[i] suffix
        }
        END { flush(); if (!total) print "UNREADABLE " route ": no routes found" }
    ' "$2"
}

names() {
    local file
    for file in "$PUBLIC"/api/*/endpoints.php; do routes "$(basename "$(dirname "$file")")" "$file"; done
    for file in "$PUBLIC"/crons/*.php; do echo "crons/$(basename "$file" .php)"; done
}

shopt -s nullglob
FOUND=$(names | LC_ALL=C sort -u)
if ! grep -q '^GET ' <<<"$FOUND" || ! grep -q '^crons/' <<<"$FOUND"; then
    echo "No API routes or no jobs found under $PUBLIC"
    exit 1
fi

UNKNOWN=$(LC_ALL=C comm -23 <(echo "$FOUND") <(sed -nE 's/^(supported|unsupported) //p' "$HERE/known.txt" | LC_ALL=C sort -u))
if [[ -n "$UNKNOWN" ]]; then
    echo "Upstream has these, which known.txt does not list:"
    # shellcheck disable=SC2001
    sed 's/^/  /' <<<"$UNKNOWN"
    exit 1
fi
echo "All $(wc -l <<<"$FOUND") routes and jobs of upstream are known"
