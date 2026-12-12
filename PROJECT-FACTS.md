# Project facts (read by the instrument run, updated by hand)

This file holds only facts that the tests measure; it is not a to-do list. The to-do list is
`回来待办（一次点完）.md` (currently empty).

## 1. Shipped bundles (6)

The phone profile ships 6 `@local/*` bundles:

- `@local/dsh-phone-tools`
- `@local/dsh-plan`
- `@local/dsh-mobile-settings`
- `@local/dsh-router`
- `@local/dsh-persona`
- `@local/dsh-memory`

## 2. Bridge endpoints (14)

`PhoneBridge.kt` currently declares **14 个**端点.

## 8. Deliverable

Latest reproducible package: `91fd8d65f58a7ddf` (100,426,417 bytes), built twice from clean by
`tools/release.ps1 -Twice` with byte-identical output.

## 9. Copy-pasteable commands

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools/device-acceptance.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File tools/release.ps1 -Twice
powershell -NoProfile -ExecutionPolicy Bypass -File tools/build-shell.ps1 -Task assembleDebug -Clean
```
