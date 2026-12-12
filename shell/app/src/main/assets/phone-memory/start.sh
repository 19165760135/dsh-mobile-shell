#!/system/bin/sh
# start.sh — start the phone-memory UI on 127.0.0.1:8899.
#
# The Android app ships node as a shared-library-named executable
# (/data/app/<pkg>/lib/arm64/libnode.so). Its exact /data/app path changes on
# every APK install, so resolve it from the installed `bin/node` wrapper first,
# then fall back to known locations.
set -u
DIR=$(cd "$(dirname "$0")" && pwd)

NODE="${DSH_NODE:-}"
if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
    NODE=$(sed -n 's/^exec "\(.*libnode\.so\)" "\$@"/\1/p' /data/data/dsh.mobile/files/usr/bin/node 2>/dev/null | head -n 1)
fi
if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
    for c in \
        "$DIR/../../bin/node" \
        "$DIR/../../bin/libnode.so"
    do
        if [ -x "$c" ]; then NODE="$c"; break; fi
    done
fi
if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
    echo "start.sh: node binary not found" >&2
    exit 1
fi

echo "start.sh: node = $NODE"
exec "$NODE" "$DIR/server.mjs"
