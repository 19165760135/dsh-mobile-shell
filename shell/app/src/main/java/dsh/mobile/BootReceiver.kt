package dsh.mobile

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * Start the host after boot or after the app is reinstalled.
 *
 * Measured need (P30 notes): the app only started its host when a human opened the Activity, so every reboot
 * needed a manual launch before any service was up. The user keeps the phone charging and expects the host to be
 * there; this receiver is what makes that true without an unlock.
 *
 * Android 15 restricts BOOT_COMPLETED foreground-service starts by type. `specialUse` (the type HostService now
 * uses) is one that remains allowed; the start is still wrapped in a catch because a vendor ROM may refuse it.
 */
class BootReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED,
            Intent.ACTION_MY_PACKAGE_REPLACED,
            "android.intent.action.QUICKBOOT_POWERON",
            -> {
                try {
                    HostService.start(context)
                    Log.i(HostService.TAG, "boot receiver: host service start requested (${intent.action})")
                } catch (t: Throwable) {
                    Log.i(HostService.TAG, "boot receiver: start refused: ${t.message}")
                }
            }
        }
    }
}
