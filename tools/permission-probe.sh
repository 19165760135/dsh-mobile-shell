#!/system/bin/sh
# Capability probe: run the same checks as app uid and as shell uid (adb / rish), then compare.
# Print one `NAME=OK|NO|...` line per check so the result can be diffed instead of read as prose.
echo "WHO=$(id -u):$(id -un)"
for p in /sdcard/Download /data/local/tmp /system/bin /system/xbin /data/data/dsh.mobile; do
  if [ -r "$p" ]; then echo "READ_$p=OK"; else echo "READ_$p=NO"; fi
done
if [ -w /sdcard/Download ]; then echo "WRITE_/sdcard/Download=OK"; else echo "WRITE_/sdcard/Download=NO"; fi
if touch /sdcard/Download/.dsh_probe 2>/dev/null; then echo "TOUCH_/sdcard/Download=OK"; rm -f /sdcard/Download/.dsh_probe; else echo "TOUCH_/sdcard/Download=NO"; fi
if touch /data/local/tmp/.dsh_probe 2>/dev/null; then echo "TOUCH_/data/local/tmp=OK"; rm -f /data/local/tmp/.dsh_probe; else echo "TOUCH_/data/local/tmp=NO"; fi
if ls /data/data/com.tencent.mm >/dev/null 2>&1; then echo "READ_OTHER_APP=OK"; else echo "READ_OTHER_APP=NO"; fi
if command -v pm >/dev/null 2>&1 && pm list packages >/dev/null 2>&1; then echo "PM=OK"; else echo "PM=NO"; fi
if am get-current-user >/dev/null 2>&1; then echo "AM=OK"; else echo "AM=NO"; fi
if settings get global low_power >/dev/null 2>&1; then echo "SETTINGS=OK"; else echo "SETTINGS=NO"; fi
if dumpsys meminfo >/dev/null 2>&1; then echo "DUMPSYS=OK"; else echo "DUMPSYS=NO"; fi
if cmd -l >/dev/null 2>&1; then echo "CMD=OK"; else echo "CMD=NO"; fi
if command -v su >/dev/null 2>&1; then echo "SU=$(command -v su)"; else echo "SU=NO"; fi
if command -v curl >/dev/null 2>&1; then echo "CURL=OK"; else echo "CURL=NO"; fi
if command -v nc >/dev/null 2>&1; then echo "NC=OK"; else echo "NC=NO"; fi
echo "END"
