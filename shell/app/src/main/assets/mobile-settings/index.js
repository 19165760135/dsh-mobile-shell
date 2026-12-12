/** @local/dsh-mobile-settings -- host half.
 *
 *  All of this bundle's work happens in the client half (./client.js): a settings page for the Android shell and
 *  a model-role block inside the models settings section. The host half therefore only announces itself, which is
 *  what makes the activation line a usable signal in the device log.
 *
 *  The operations the page offers belong to the shell, not to this host process:
 *    * restarting the node host, and
 *    * requesting Shizuku authorization (a user-only action -- the installed guidance in user-actions.md says an
 *      action that grants or confirms authority stays user-only, so it is deliberately NOT exposed as a tool)
 *  The page reaches them through the shell's own loopback bridge, the same API the phone-tools bundle uses.
 */
console.log('[dsh-mobile-settings] activated (client half provides the settings page: tier, restart, Shizuku request, modules, run-code lookup)')

export function apply() {
  return () => {}
}
