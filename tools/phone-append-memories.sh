#!/system/bin/sh
set -e
BASE=/data/data/dsh.mobile/files/usr/dsh-home/phone-memory
cp "$BASE/scope-default.jsonl" "$BASE/scope-default.jsonl.bak-daily"
cat /data/local/tmp/phone-inbox.jsonl >> "$BASE/scope-default.jsonl"
wc -l "$BASE/scope-default.jsonl"
