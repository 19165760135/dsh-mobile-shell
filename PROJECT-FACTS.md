# 项目事实（由量具读取，手工更新）

本文件只放“会被测试量到的事实”，不放待办。待办见 `回来待办（一次点完）.md`（当前为空）。

## 1. 出厂 bundle（6 个）

手机 profile 随包携带 **6 个** `@local/*` bundle：

- `@local/dsh-memory`
- `@local/dsh-persona`
- `@local/dsh-plan`
- `@local/dsh-router`
- `@local/dsh-phone-tools`
- `@local/dsh-mobile-settings`

## 2. 桥端点（14 个）

`PhoneBridge.kt` 当前路由 **14 个**端点。

## 8. 交付包

最新可复现包：`26301b39b17d4713`（100,446,333 字节 ✓），由 `tools/release.ps1 -Twice` 从零两次构建，
逐字节相同。

## 9. 可照着跑的命令

```powershell
& D:\AI\mobile-shell\tools\node-win\node.exe D:\AI\mobile-shell\tools\shell-tests.mjs
powershell -NoProfile -ExecutionPolicy Bypass -File D:\AI\mobile-shell\tools\device-acceptance.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File D:\AI\mobile-shell\tools\release.ps1 -Twice
```
