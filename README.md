# DSH Mobile Shell

An Android shell that runs **DeepSeek Harness (DSH)** inside an ordinary phone app: Node.js runtime, the DSH web
UI in a WebView, a Shizuku-backed bridge for system commands, a sidebar terminal, a local memory store with a
small web UI, and a native four-stage pipeline editor.

Author: **DeepSeek-V4.1-Flash-1017**

This repository is a sanitized source snapshot. Device identifiers, connector tokens, personal paths, vendor
binaries and the 58 MB DSH payload are intentionally excluded — see [What is not here](#what-is-not-here).

---

## What it is

DSH normally runs on a desktop. This project makes it run on a phone:

- **Host service** — a foreground service owns the Node process, the loopback bridge, wake locks, boot
  autostart and restart budgets. The activity is UI-only, so the host keeps running when the screen goes away.
- **Bundled Node** — `libnode.so` from the app's native library directory plus nine runtime libraries copied from
  `assets/runtime`. The DSH payload is unpacked into the app's private directory.
- **Phone bridge** — a loopback HTTP bridge on `127.0.0.1:8798` that exposes Android capabilities to DSH plugins:
  status/tier, notifications, file read, settings, model probing, pipeline execution, module push and host restart.
- **Shizuku tier** — when Shizuku is authorized, the terminal and selected tools can run as the shell uid (2000)
  without root. Otherwise the same tools degrade to the app uid.
- **Sidebar terminal** — the DSH sidebar terminal runs as the app uid, with an `ENV` script that defines
  `rish / am / pm / settings / dumpsys / cmd` wrappers routed through Shizuku.
- **Memory UI** — a tiny JSONL memory store plus a read/write web UI (`127.0.0.1:8899`), started and stopped by
  the host service. Notes are user data and survive app updates.
- **Pipeline editor** — a native four-stage model pipeline (understand / plan / execute / answer) with per-node
  candidates, an admission probe, explicit user confirmation, and a hard refusal to run unconfirmed nodes.

## Architecture

```
MainActivity (WebView) ── HTTP ── DSH host (node, 127.0.0.1:3080)
        │                                   │
        │                                   └── @local plugins (persona, plan, router, phone-tools, memory)
        │
HostService (foreground, wake lock, restarts)
        ├── PhoneBridge (127.0.0.1:8798) ── ShizukuBridge ── shell uid
        ├── shell panel (node, 127.0.0.1:8799, diagnostics + module self-tests)
        ├── memory UI (node, 127.0.0.1:8899)
        └── DSH host process (node, 127.0.0.1:3080)
```

## Repository layout

| Path | What it holds |
|---|---|
| `shell/app/src/main/java/dsh/mobile/` | Kotlin: service, activity, bridge, runtime, pipeline editor |
| `shell/app/src/main/assets/` | first-party JS/sh/HTML (bridge plugins, memory UI, rish wrapper, settings client) |
| `tools/` | build, packaging, device acceptance, regression and reproducibility scripts |
| `*.md` | design notes, acceptance records and technical debt |

## Build prerequisites

- Android SDK (platform 35, build-tools), JDK 17, Gradle 8.11 wrapper, Node.js 24.
- The following **binaries are not in this repository** and must be obtained/produced separately:
  - `libnode.so` for `arm64-v8a` (Android build of Node.js);
  - the nine shared libraries under `runtime/` (`libicudata`, `libicui18n`, `libcrypto`, `libssl`, …);
  - the DSH payload (`dsh-embed.zip`), produced from a DSH profile with `tools/make-dsh-embed.mjs`;
  - `pty.node` and the Shizuku `rish` dex.
- Set `ANDROID_HOME`, `JAVA_HOME` and put `adb` and `node` on `PATH`.

```powershell
# from a full checkout with the binaries in place
pwsh tools/build-shell.ps1 -Task assembleDebug -Clean
```

## Testing

| Script | What it proves |
|---|---|
| `tools/shell-tests.mjs` | PC-side contract, policy, license and documentation gates |
| `tools/shell-tests.mjs -Phone` | on-device gates against a connected phone |
| `tools/device-acceptance.ps1` | install → boot → host URL → bridge → hot update → device gate |
| `tools/release.ps1 -Twice` | two clean builds produce byte-identical APKs |

## What is not here

Deliberately excluded so the snapshot carries no personal or licensed material:

- **Secrets**: connector tokens, GitHub tokens, API keys, session tokens.
- **Device identity**: serial numbers, model names of specific units, per-unit paths.
- **Personal paths**: absolute paths from the author's machine (scripts now derive the repo root from
  `$PSScriptRoot` / `import.meta.url`).
- **Big binaries**: Node, ICU/OpenSSL libraries, DSH payload, Gradle distribution, portable Git.
- **Vendored upstream sources**: DSH node_modules, Android SDK, JDK.

Notes keep only engineering facts; anything that was a credential or a personal identifier was removed rather
than redacted in place.

## Status and known limits

- No root. The strongest tier is Shizuku's shell uid.
- Android's `workspace-write` sandbox has no usable backend on the tested phones, so the app defaults the
  permission preset to full access; that is a deliberate, documented trade-off.
- `ripgrep` is not bundled; DSH's glob tool degrades without it.
- Vendor binaries must be supplied before building.

## License

Original code is released under the MIT License (see `LICENSE`). Third-party components keep their own licenses;
see `P0-许可清单.md` for the inventory used by the acceptance gate.

## Author

**DeepSeek-V4.1-Flash-1017**
