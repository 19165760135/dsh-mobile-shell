#!/system/bin/sh
# memory.sh — a tiny JSONL memory bank.
#
#   memory.sh add <text...>     append one memory
#   memory.sh list              print every memory, oldest first
#   memory.sh search <keyword>  print memories whose text contains keyword
#   memory.sh edit <id> <text>  replace one memory's text (ts kept)
#   memory.sh delete <id>       remove one memory
#   memory.sh path              print the data file
#
# Storage: one JSON object per line, in notes.jsonl next to this script:
#   {"id":"m...","ts":"2026-12-12T03:02:11Z","text":"..."}
set -u

DIR=$(cd "$(dirname "$0")" && pwd)
FILE="$DIR/notes.jsonl"

usage() {
    cat <<'EOF'
memory.sh — a tiny JSONL memory bank

usage:
  memory.sh add <text...>     append one memory
  memory.sh list              list every memory (oldest first)
  memory.sh search <keyword>  list memories whose text contains keyword
  memory.sh edit <id> <text>  replace one memory's text (timestamp kept)
  memory.sh delete <id>       remove one memory
  memory.sh path              print the data file path
EOF
}

[ -f "$FILE" ] || : > "$FILE" 2>/dev/null || {
    echo "memory.sh: cannot write $FILE" >&2
    exit 1
}

# Make a shell string safe to embed inside a JSON string literal:
# backslashes escaped, double quotes escaped, tabs/newlines flattened.
json_escape() {
    sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/	/ /g' \
        | tr -d '\r' \
        | tr '\n' ' ' \
        | sed -e 's/[ ]*$//'
}

new_id() {
    printf 'm%s-%s-%s' "$(date -u +%Y%m%d%H%M%S)" "$$" "${RANDOM:-0}"
}

cmd_add() {
    if [ "$#" -eq 0 ]; then
        usage >&2
        exit 2
    fi
    text=$*
    esc=$(printf '%s' "$text" | json_escape)
    id=$(new_id)
    ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    printf '{"id":"%s","ts":"%s","text":"%s"}\n' "$id" "$ts" "$esc" >> "$FILE" || {
        echo "memory.sh: append failed" >&2
        exit 1
    }
    printf 'added  %s\n       %s\n' "$id" "$text"
}

# Print rows from notes.jsonl. $1 = mode ("list" or "search"), $2 = keyword.
# Text is always the last JSON field, so it can be sliced reliably; the
# lenient unescape turns \\ and \" back into literal characters for display.
print_rows() {
    awk -v mode="$1" -v kw="$2" '
        function unesc(s,   out, i, c, n) {
            out = ""
            n = length(s)
            for (i = 1; i <= n; i++) {
                c = substr(s, i, 1)
                if (c == "\\" && i < n) {
                    i++
                    out = out substr(s, i, 1)
                } else {
                    out = out c
                }
            }
            return out
        }
        BEGIN { shown = 0; n_invalid = 0 }
        {
            line = $0
            if (line == "") next
            if (match(line, /"id":"[^"]*"/) == 0) { n_invalid++; next }
            id = substr(line, RSTART + 6, RLENGTH - 7)
            if (match(line, /"ts":"[^"]*"/) == 0) { n_invalid++; next }
            ts = substr(line, RSTART + 6, RLENGTH - 7)
            p = index(line, "\"text\":\"")
            if (p == 0) { n_invalid++; next }
            txt = substr(line, p + 8)
            sub(/"\}$/, "", txt)
            txt = unesc(txt)
            if (mode == "search" && index(tolower(txt), tolower(kw)) == 0) next
            ++shown
            printf "%3d. [%s] %s\n", shown, ts, txt
            printf "     id=%s\n", id
        }
        END {
            if (shown == 0) printf "(no memories)\n"
            printf "total: %d\n", shown
            if (n_invalid > 0) printf "skipped %d invalid line(s)\n", n_invalid
        }
    ' "$FILE"
}

cmd_list() {
    print_rows list ""
}

cmd_search() {
    if [ "$#" -eq 0 ]; then
        echo "memory.sh: search needs a keyword" >&2
        usage >&2
        exit 2
    fi
    kw=$*
    printf 'search %s\n' "$kw"
    print_rows search "$kw"
}

cmd_edit() {
    if [ "$#" -lt 2 ]; then
        echo "memory.sh: edit needs <id> <text...>" >&2
        usage >&2
        exit 2
    fi
    id=$1
    shift
    text=$*
    esc=$(printf '%s' "$text" | json_escape)
    tmp="$FILE.tmp.$$"
    awk -v id="$id" -v esc="$esc" '
        BEGIN { done = 0 }
        {
            line = $0
            if (!done && match(line, /"id":"[^"]*"/) && substr(line, RSTART + 6, RLENGTH - 7) == id) {
                if (match(line, /"ts":"[^"]*"/)) {
                    ts = substr(line, RSTART + 6, RLENGTH - 7)
                    printf "{\"id\":\"%s\",\"ts\":\"%s\",\"text\":\"%s\"}\n", id, ts, esc
                    done = 1
                    next
                }
            }
            print line
        }
        END { if (!done) exit 3 }
    ' "$FILE" > "$tmp"
    st=$?
    if [ "$st" -eq 3 ]; then
        rm -f "$tmp"
        echo "memory.sh: no memory with id $id" >&2
        exit 1
    fi
    if [ "$st" -ne 0 ]; then
        rm -f "$tmp"
        echo "memory.sh: edit failed" >&2
        exit 1
    fi
    mv "$tmp" "$FILE"
    printf 'edited %s\n       %s\n' "$id" "$text"
}

cmd_delete() {
    if [ "$#" -ne 1 ]; then
        echo "memory.sh: delete needs <id>" >&2
        usage >&2
        exit 2
    fi
    id=$1
    tmp="$FILE.tmp.$$"
    awk -v id="$id" '
        BEGIN { done = 0 }
        {
            line = $0
            if (!done && match(line, /"id":"[^"]*"/) && substr(line, RSTART + 6, RLENGTH - 7) == id) {
                done = 1
                next
            }
            print line
        }
        END { if (!done) exit 3 }
    ' "$FILE" > "$tmp"
    st=$?
    if [ "$st" -eq 3 ]; then
        rm -f "$tmp"
        echo "memory.sh: no memory with id $id" >&2
        exit 1
    fi
    if [ "$st" -ne 0 ]; then
        rm -f "$tmp"
        echo "memory.sh: delete failed" >&2
        exit 1
    fi
    mv "$tmp" "$FILE"
    printf 'deleted %s\n' "$id"
}

case "${1:-help}" in
    add)    shift; cmd_add "$@" ;;
    list)   cmd_list ;;
    search) shift; cmd_search "$@" ;;
    edit)   shift; cmd_edit "$@" ;;
    delete) shift; cmd_delete "$@" ;;
    path)   printf '%s\n' "$FILE" ;;
    help|-h|--help) usage ;;
    *)      usage >&2; exit 2 ;;
esac
