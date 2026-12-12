// Mino Reader's Android code (T144, T149): finding Macs on the Wi-Fi, sealing keys with the Android Keystore, and
// reading aloud with the phone's text-to-speech (`Speech.kt`).
// Called from the app's Rust (`mobile/native/src/lib.rs`), never from the page.

package app.mino.reader.device

import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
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

@InvokeArg
class SentenceArg {
    var text: String = ""
    var pause: Int = 0
    var slow: Boolean = false
}

/** What `speech` is asked to do; each action reads the fields it needs. */
@InvokeArg
class SpeechArgs {
    var action: String = "state"
    var sentences: List<SentenceArg>? = null
    var index: Int = 0
    var title: String = ""
    var lang: String = "zh"
    var voice: String? = null
    var rate: Float = 1.0f
    var pitch: Float = 1.0f
    var text: String = ""
    var minutes: Int = 0
}

private const val KEY_ALIAS = "mino-reader-pairing-keys"
private const val IV_BYTES = 12
private const val TAG_BITS = 128
private const val MAX_SECONDS = 10
/** The engine refuses text longer than about 4000 characters; a sentence the page cut is far shorter. */
private const val MAX_SENTENCE = 3000
/** The longest sleep timer the page offers is 90 minutes; this only bounds what it may ask. */
private const val MAX_SLEEP_MINUTES = 24 * 60
private const val NOTIFICATION_REQUEST = 4716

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

    /**
     * Reading aloud (T149): `voices`, `start`, `pause`, `resume`, `seek`, `configure`, `preview`, `stop`, and `state`,
     * which every answer is: where the reading is, so the page can follow it.
     */
    @Command
    fun speech(invoke: Invoke) {
        val args = try { invoke.parseArgs(SpeechArgs::class.java) } catch (error: Exception) { invoke.reject("SPEECH_FAILED"); return }
        Speech.attach(activity)
        Speech.whenReady {
            if (!Speech.available() && !OwnVoice.available(activity)) { invoke.reject("SPEECH_UNAVAILABLE"); return@whenReady }
            val rate = args.rate.coerceIn(0.5f, 3.0f)
            val pitch = args.pitch.coerceIn(0.5f, 2.0f)
            val reply = JSObject()
            when (args.action) {
                "voices" -> {
                    val list = JSArray()
                    // Mino's own voice first: it reads Chinese (and English words in it) far less mechanically.
                    if (OwnVoice.available(activity)) list.put(JSObject().apply { put("name", OwnVoice.NAME); put("lang", "zh-CN"); put("quality", 1000) })
                    Speech.voices().forEach { voice ->
                        list.put(JSObject().apply { put("name", voice.name); put("lang", voice.locale.toLanguageTag()); put("quality", voice.quality) })
                    }
                    reply.put("voices", list)
                }
                "start" -> {
                    askForNotifications()
                    val sentences = args.sentences.orEmpty().filter { it.text.isNotBlank() }.map { Spoken(it.text.take(MAX_SENTENCE), it.pause.coerceIn(0, 3000), it.slow) }
                    Speech.start(sentences, args.index, args.title.take(200), if (args.lang == "en") "en" else "zh", args.voice, rate, pitch)
                }
                "pause" -> Speech.pause()
                "resume" -> Speech.resume()
                "seek" -> Speech.seek(args.index)
                "configure" -> Speech.configure(args.voice, rate, pitch)
                "preview" -> Speech.preview(args.text.take(MAX_SENTENCE), args.voice, if (args.lang == "en") "en" else "zh", rate, pitch)
                "stop" -> Speech.stop()
                "sleep" -> Speech.sleep(args.minutes.coerceIn(0, MAX_SLEEP_MINUTES))
                "state" -> {}
                else -> { invoke.reject("SPEECH_FAILED"); return@whenReady }
            }
            reply.put("status", Speech.status.name.lowercase())
            reply.put("seq", Speech.seq)
            reply.put("index", Speech.current)
            reply.put("sleepLeft", Speech.sleepLeft())
            invoke.resolve(reply)
        }
    }

    /** Android 13 and later ask before an app shows notifications; reading goes on either way, only the controls hide. */
    private fun askForNotifications() {
        if (Build.VERSION.SDK_INT < 33) return
        if (activity.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
        activity.requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), NOTIFICATION_REQUEST)
    }

    /** The name the user gave the phone, or its model. */
    @Command
    fun deviceName(invoke: Invoke) {
        val named = if (Build.VERSION.SDK_INT >= 25) Settings.Global.getString(activity.contentResolver, Settings.Global.DEVICE_NAME) else null
        invoke.resolve(JSObject().apply { put("data", named?.takeIf { it.isNotBlank() } ?: Build.MODEL ?: "Android") })
    }
}
