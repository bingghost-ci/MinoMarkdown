// Mino Reader's Android code (T144): finding Macs on the Wi-Fi and sealing keys with the Android Keystore.
// Called from the app's Rust (`mobile/native/src/lib.rs`), never from the page.

package app.mino.reader.device

import android.app.Activity
import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@InvokeArg
class DiscoverArgs {
    var seconds: Int = 3
    var service: String = "_mino._tcp"
}

@InvokeArg
class DataArgs {
    lateinit var data: String
}

private const val KEY_ALIAS = "mino-reader-pairing-keys"
private const val IV_BYTES = 12
private const val TAG_BITS = 128
private const val MAX_SECONDS = 10

@TauriPlugin
class DevicePlugin(private val activity: Activity) : Plugin(activity) {
    private val main = Handler(Looper.getMainLooper())

    /** The Macs advertising the service now. NsdManager resolves one service at a time, so they are resolved in turn. */
    @Command
    fun discover(invoke: Invoke) {
        val args = invoke.parseArgs(DiscoverArgs::class.java)
        val seconds = args.seconds.coerceIn(1, MAX_SECONDS)
        val nsd = activity.getSystemService(Context.NSD_SERVICE) as NsdManager
        val wifi = activity.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
        val lock = wifi.createMulticastLock("mino-reader-discovery").apply { setReferenceCounted(false); acquire() }
        val waiting = ArrayDeque<NsdServiceInfo>()
        val found = LinkedHashMap<String, JSObject>()
        var resolving = false
        var finished = false

        fun resolveNext() {
            if (finished || resolving) return
            val next = waiting.removeFirstOrNull() ?: return
            resolving = true
            @Suppress("DEPRECATION")
            nsd.resolveService(next, object : NsdManager.ResolveListener {
                override fun onResolveFailed(info: NsdServiceInfo, code: Int) { main.post { resolving = false; resolveNext() } }
                override fun onServiceResolved(info: NsdServiceInfo) {
                    main.post {
                        resolving = false
                        val id = info.attributes["id"]?.let { String(it, Charsets.UTF_8) } ?: ""
                        @Suppress("DEPRECATION")
                        val address = info.host?.hostAddress
                        if (id.isNotEmpty() && address != null) {
                            val entry = found[id] ?: JSObject().apply {
                                put("name", info.serviceName); put("id", id); put("port", info.port); put("addresses", JSArray())
                            }
                            val addresses = entry.getJSONArray("addresses")
                            if ((0 until addresses.length()).none { addresses.getString(it) == address }) addresses.put(address)
                            found[id] = entry
                        }
                        resolveNext()
                    }
                }
            })
        }

        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(type: String) {}
            override fun onDiscoveryStopped(type: String) {}
            override fun onStartDiscoveryFailed(type: String, code: Int) { main.post { finish(invoke, found, lock) { finished = true } } }
            override fun onStopDiscoveryFailed(type: String, code: Int) {}
            override fun onServiceFound(info: NsdServiceInfo) { main.post { waiting.addLast(info); resolveNext() } }
            override fun onServiceLost(info: NsdServiceInfo) {}
        }
        main.post {
            try { nsd.discoverServices(args.service, NsdManager.PROTOCOL_DNS_SD, listener) } catch (error: Exception) { finish(invoke, found, lock) { finished = true }; return@post }
            main.postDelayed({
                if (!finished) {
                    try { nsd.stopServiceDiscovery(listener) } catch (_: Exception) {}
                    finish(invoke, found, lock) { finished = true }
                }
            }, seconds * 1000L)
        }
    }

    private fun finish(invoke: Invoke, found: Map<String, JSObject>, lock: WifiManager.MulticastLock, done: () -> Unit) {
        done()
        if (lock.isHeld) lock.release()
        val list = JSArray()
        found.values.forEach { list.put(it) }
        invoke.resolve(JSObject().apply { put("found", list) })
    }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return generator.generateKey()
    }

    /** Encrypts text; the answer is base64 of the IV followed by the ciphertext. */
    @Command
    fun seal(invoke: Invoke) {
        try {
            val plain = invoke.parseArgs(DataArgs::class.java).data.toByteArray(Charsets.UTF_8)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
            val sealed = cipher.iv + cipher.doFinal(plain)
            invoke.resolve(JSObject().apply { put("data", Base64.encodeToString(sealed, Base64.NO_WRAP)) })
        } catch (error: Exception) {
            invoke.reject("KEYSTORE_FAILED")
        }
    }

    @Command
    fun unseal(invoke: Invoke) {
        try {
            val sealed = Base64.decode(invoke.parseArgs(DataArgs::class.java).data, Base64.NO_WRAP)
            if (sealed.size <= IV_BYTES) throw IllegalArgumentException()
            val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, sealed, 0, IV_BYTES)) }
            val plain = cipher.doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES)
            invoke.resolve(JSObject().apply { put("data", String(plain, Charsets.UTF_8)) })
        } catch (error: Exception) {
            invoke.reject("KEYSTORE_FAILED")
        }
    }

    /** The name the user gave the phone, or its model. */
    @Command
    fun deviceName(invoke: Invoke) {
        val named = if (Build.VERSION.SDK_INT >= 25) Settings.Global.getString(activity.contentResolver, Settings.Global.DEVICE_NAME) else null
        invoke.resolve(JSObject().apply { put("data", named?.takeIf { it.isNotBlank() } ?: Build.MODEL ?: "Android") })
    }
}
