// shell/app/src/main/assets/app/permissions.mjs -- P3 module 2: capabilities and permission tiers.
//
// User's fixed premise #1: permissions are layered as "Shizuku first, ordinary permissions as the fallback",
// and every tool must degrade gracefully instead of failing.
//
// This module therefore does one job: given (a) which capabilities a tool wants and (b) a probe of what the
// device actually offers at this moment, decide WHICH TIER each capability will run on -- and say so out loud.
// It never throws for a missing capability; it returns a plan plus a human-readable reason, because "the tool
// must still be usable in some form" is the requirement, not "the tool must work identically everywhere".
//
// Everything device-specific is INJECTED (opts.probe, opts.call), so all of this is checkable offline.
// The four capability families are the ones the user named: notification, file, screen capture, accessibility.

export const TIERS = ['shizuku', 'ordinary', 'none']

/** Capability catalogue: what each one needs, and what it becomes without the preferred tier. */
export const CAPABILITIES = {
  read_notification: { needs: 'shizuku', tier1: 'read all notifications via shell dumpsys', tier2: 'only our own notifications', degrade: 'limited' },
  post_notification: { needs: 'ordinary', tier1: 'post via NotificationManager', tier2: null, degrade: 'full' },
  file_read_appdir: { needs: 'ordinary', tier1: 'our own files dir', tier2: null, degrade: 'full' },
  file_read_shared: { needs: 'ordinary', tier1: 'shared storage with READ_MEDIA permission', tier2: 'only what the user picked', degrade: 'limited' },
  file_read_any: { needs: 'shizuku', tier1: 'arbitrary paths through the shell user', tier2: null, degrade: 'unavailable' },
  screen_capture: { needs: 'shizuku', tier1: 'screencap through shell', tier2: 'MediaProjection after a user consent dialog', degrade: 'limited' },
  a11y_query: { needs: 'ordinary', tier1: 'AccessibilityService after the user enables it', tier2: null, degrade: 'full' },
  a11y_action: { needs: 'ordinary', tier1: 'gestures through AccessibilityService', tier2: null, degrade: 'full' },
  shell_exec: { needs: 'shizuku', tier1: 'run commands as the shell user', tier2: null, degrade: 'unavailable' },
}

/**
 * Turn a device probe into a per-capability plan.
 * probe: { shizuku: boolean, accessibility: boolean, notifications: boolean, mediaProjection: boolean }
 */
export function planCapabilities(wanted, probe = {}) {
  const plan = []
  for (const name of wanted) {
    const cap = CAPABILITIES[name]
    if (!cap) { plan.push({ capability: name, tier: 'none', ok: false, reason: '未登记的能力（拒绝执行而不是猜）' }); continue }
    const hasPreferred = cap.needs === 'ordinary' ? true : probe.shizuku === true
    if (hasPreferred) {
      plan.push({ capability: name, tier: cap.needs === 'ordinary' ? 'ordinary' : 'shizuku', ok: true, how: cap.tier1, reason: '首选档可用' })
      continue
    }
    if (cap.tier2) {
      plan.push({ capability: name, tier: 'ordinary', ok: true, how: cap.tier2, degraded: true, reason: 'Shizuku 不在 ⇒ 降级到常权档（' + cap.degrade + '）' })
    } else {
      plan.push({ capability: name, tier: 'none', ok: false, degraded: true, reason: 'Shizuku 不在且无降级路径 ⇒ 明确不可用（不假装能做）' })
    }
  }
  return plan
}

/** Execute a capability plan. `opts.call(capability, how, tier)` performs the actual work and is injected. */
export async function runCapabilities(wanted, probe, opts = {}) {
  if (typeof opts.call !== 'function') throw new Error('runCapabilities requires opts.call (injected device bridge)')
  const plan = planCapabilities(wanted, probe)
  const done = []
  for (const step of plan) {
    if (!step.ok) { done.push({ ...step, executed: false }); continue }
    try {
      const r = await opts.call(step.capability, step.how, step.tier)
      done.push({ ...step, executed: true, result: r ?? null })
    } catch (e) {
      // A failed capability must not take the whole tool down: record it and keep going.
      done.push({ ...step, executed: false, error: String((e && e.message) || e) })
    }
  }
  return done
}

/** A one-line summary a tool can log or show: what ran, on which tier, and what was refused. */
export function summarize(done) {
  const ran = done.filter((d) => d.executed)
  const refused = done.filter((d) => !d.executed && !d.error)
  const failed = done.filter((d) => d.error)
  return {
    ran: ran.map((d) => d.capability + '@' + d.tier + (d.degraded ? '(降级)' : '')),
    refused: refused.map((d) => d.capability),
    failed: failed.map((d) => d.capability + ': ' + d.error),
  }
}
