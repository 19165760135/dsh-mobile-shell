# Changelog

## v0.1.1 — 2026-12-15

### Fixed

- **File and photo attachments now reach the model.** The WebView had no `onShowFileChooser`, so the attach button
  opened nothing. Added the chooser and its `onActivityResult` handoff (single and multiple files).
- **Android attachment storage failures.** The store walked fsync up to `/data/user/0`, which the app may not open;
  the boundary is now the app-visible home. Android also rejects hard links in this layout: images fall back to
  `rename`, file aliases to `copyFile`.
- **No `sharp` native module on the phone.** Image admission now has a pure-JS header parser and an
  original-bytes fallback, so uploads no longer fail with `Could not load the "sharp" module`. This also keeps the
  shipped tree permissively licensed.

### Changed

- Removed the native four-node model-pipeline UI (`PipelineActivity` and the settings section). The bridge endpoints
  stay, and the usage is documented in `shell/接口与使用.md`; orchestration is driven by the AI relay.
- Removed the exit-confirmation dialog and its code. Back exits immediately; the host keeps running as a foreground
  service.
- Enter always inserts a newline instead of sending: the keydown is re-dispatched as Shift+Enter by the editor, and
  sending is done with the send button.
- Role cards are now per model: `persona.models["provider/model"]` overrides the default card, selected from
  `modelSelection` at prompt assembly. The settings page edits one model's card at a time.

### Added

- `tools/daily-phone-sync.ps1`: one wired (USB adb) two-way pass per day. Pulls phone settings, notes and the DSH
  memory database into a dated snapshot, merges new memory both ways with uuid de-duplication, and syncs role cards
  with conflict detection instead of blind overwrite.
- `tools/ui-check.js` and `UI-CHECK.md`: adb/CDP UI reachability probe and the recorded result (six plugin details,
  four settings tabs).

### Verification

- Device acceptance: 9/9; device gate: 47/47.
- Reproducible release: `tools/release.ps1 -Twice`, APK content `26301b39b17d4713`, 100,446,333 bytes.
- A real upload was sent to the model: the attached `角色卡与提示词_三合一.md` was read and answered.

### Known limitations

- PC-to-phone memory items are stored without vectors, so they are keyword-searchable but not in the phone's
  semantic index until re-embedded.
- The wireless (non-USB) transport remains blocked: the test phone has no usable Wi-Fi; it is tracked in
  `LONG-TERM-TODO.md`.
