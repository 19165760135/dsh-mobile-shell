# Sourced by interactive /system/bin/sh (ENV). The terminal itself stays app uid so it can enter the workspace
# under /data/data/dsh.mobile; these wrappers route the system commands that need a shell identity through
# Shizuku (rish), which is the closest this phone gets to a desktop terminal without root.
rish() {
  if [ "$#" -eq 0 ]; then
    RISH_APPLICATION_ID=dsh.mobile /system/bin/app_process \
      -Djava.class.path=/data/user/0/dsh.mobile/files/usr/rish/rish_shizuku.dex \
      /system/bin --nice-name=rish rikka.shizuku.shell.ShizukuShellLoader
  elif [ "$1" = "-c" ]; then
    RISH_APPLICATION_ID=dsh.mobile /system/bin/app_process \
      -Djava.class.path=/data/user/0/dsh.mobile/files/usr/rish/rish_shizuku.dex \
      /system/bin --nice-name=rish rikka.shizuku.shell.ShizukuShellLoader "$@"
  else
    RISH_APPLICATION_ID=dsh.mobile /system/bin/app_process \
      -Djava.class.path=/data/user/0/dsh.mobile/files/usr/rish/rish_shizuku.dex \
      /system/bin --nice-name=rish rikka.shizuku.shell.ShizukuShellLoader -c "$*"
  fi
}
am() { rish "am $*"; }
pm() { rish "pm $*"; }
settings() { rish "settings $*"; }
dumpsys() { rish "dumpsys $*"; }
cmd() { rish "cmd $*"; }
