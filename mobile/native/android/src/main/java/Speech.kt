// Reading aloud (T149) with the phone's own text-to-speech engine: no model of our own, nothing sent anywhere (voices
// that need the network are left out). The page hands over a document already cut into sentences, each with the
// pause after it; this object feeds them to the engine a few at a time, so it goes on with the screen locked, and
// the page only asks where it is. A foreground service with a media notification keeps the process alive, and the
// headset buttons, the lock screen and a call or another app taking the sound pause it.

package app.mino.reader.device

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import java.util.Locale

/** One sentence to say: `pause` is the silence after it in ms, `slow` says it a little slower (a heading). */
class Spoken(val text: String, val pause: Int, val slow: Boolean)

object Speech {
    enum class Status { IDLE, SPEAKING, PAUSED, DONE, ERROR }

    /** How many sentences wait in the engine's queue: enough that it has the next one ready, few enough to stop at once. */
    private const val AHEAD = 3
    /** A heading is said this much slower than the text. */
    private const val SLOW = 0.9f

    private val main = Handler(Looper.getMainLooper())
    private lateinit var context: Context
    private var engine: TextToSpeech? = null
    private var ready = false
    private var failed = false
    private val waiting = ArrayList<() -> Unit>()

    private var sentences: List<Spoken> = emptyList()
    private var title = ""
    /** Which start the queue's callbacks belong to: a new start, a jump or a pause makes the old ones stale. */
    private var run = 0
    var seq = 0; private set
    var current = 0; private set
    private var queued = 0
    var status = Status.IDLE; private set
    var rate = 1.0f; private set
    var pitch = 1.0f; private set
    var voiceName: String? = null; private set
    var language = "zh"; private set
    /** Paused because a call or another app took the sound for a moment: given back, it goes on. */
    private var pausedForFocus = false
    private var focus: AudioFocusRequest? = null
    private var session: MediaSession? = null
    private var noisyRegistered = false

    fun attach(activity: Activity) { if (!this::context.isInitialized) context = activity.applicationContext }

    /** Runs `then` once the engine is up (on the main thread), or at once if it is. */
    fun whenReady(then: () -> Unit) {
        main.post {
            if (ready) { then(); return@post }
            if (failed) { failed = false; engine = null }
            waiting.add(then)
            if (engine != null) return@post
            engine = TextToSpeech(context) { code ->
                main.post {
                    ready = code == TextToSpeech.SUCCESS
                    failed = !ready
                    if (ready) setUp() else status = Status.ERROR
                    val todo = ArrayList(waiting); waiting.clear(); todo.forEach { it() }
                }
            }
        }
    }

    fun available() = ready

    private fun setUp() {
        val tts = engine ?: return
        tts.setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(id: String) { main.post { started(id) } }
            override fun onDone(id: String) { main.post { finished(id) } }
            @Deprecated("Deprecated in Java")
            override fun onError(id: String) { main.post { finished(id) } }
            override fun onError(id: String, code: Int) { main.post { finished(id) } }
            override fun onStop(id: String, interrupted: Boolean) {}
        })
    }

    /** The voices that work without the network, for `language` ("zh", "en") first, best first. */
    fun voices(): List<Voice> {
        val all = try { engine?.voices?.toList() } catch (_: Exception) { null } ?: return emptyList()
        return all.filter { !it.isNetworkConnectionRequired && !it.features.contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED) }
            .sortedWith(compareBy<Voice>({ it.locale.language }, { -it.quality }, { it.latency }, { it.name }))
    }

    /**
     * The voice to read `lang` in: the one chosen, if it is there, or the engine's best for the language. Among
     * equal quality the country that goes with the language comes first (mainland Mandarin, American English).
     */
    private fun pick(lang: String, chosen: String?): Voice? {
        val usable = voices()
        chosen?.let { name -> usable.firstOrNull { it.name == name }?.let { return it } }
        val home = if (lang == "zh") "CN" else "US"
        val wanted = usable.filter { it.locale.language == lang || (lang == "zh" && it.locale.language == "cmn") }
        return wanted.sortedWith(compareBy<Voice>({ -it.quality }, { if (it.locale.country == home) 0 else 1 }, { it.latency }, { it.name })).firstOrNull()
    }

    fun start(list: List<Spoken>, from: Int, name: String, lang: String, voice: String?, speed: Float, tone: Float): Int {
        stopEngine()
        sentences = list
        ownFailed = false
        title = name
        language = lang
        voiceName = voice
        rate = speed
        pitch = tone
        seq += 1
        current = from.coerceIn(0, maxOf(0, list.size - 1))
        if (list.isEmpty()) { status = Status.DONE; return seq }
        applyVoice()
        if (!takeFocus()) { status = Status.PAUSED; foreground(); return seq }
        status = Status.SPEAKING
        foreground()
        speakFrom(current)
        return seq
    }

    private fun applyVoice() {
        val tts = engine ?: return
        pick(language, voiceName)?.let { try { tts.voice = it } catch (_: Exception) {} } ?: run {
            tts.language = if (language == "zh") Locale.SIMPLIFIED_CHINESE else Locale.US
        }
        tts.setPitch(pitch)
    }

    /** Set when Mino's own voice failed this run: the system's reads instead until the next start. */
    private var ownFailed = false

    /**
     * Whether Mino's own voice reads (T149): when chosen, or by default for a Chinese document, and only when the app
     * carries it and it has not failed.
     */
    private fun ownVoice(lang: String = language, chosen: String? = voiceName): Boolean =
        !ownFailed && OwnVoice.available(context) && (chosen == OwnVoice.NAME || (chosen == null && lang == "zh"))

    /** Clears the engine's queue and says the document again from sentence `index`. */
    private fun speakFrom(index: Int) {
        run += 1
        engine?.stop()
        OwnVoice.stop()
        current = index
        queued = index
        if (ownVoice()) {
            val mine = run
            OwnVoice.play(context, sentences, index, rate, pitch,
                onSentence = { at -> if (run == mine) { current = at; notifyChanged() } },
                onEnd = { if (run == mine && status == Status.SPEAKING) { current = sentences.size - 1; finish() } },
                onError = { if (run == mine) { ownFailed = true; if (status == Status.SPEAKING) speakFrom(current) } })
            return
        }
        if (engine == null) { status = Status.ERROR; notifyChanged(); return }
        fill()
    }

    /** Keeps `AHEAD` sentences in the engine's queue past the one being said. */
    private fun fill() {
        val tts = engine ?: return
        while (status == Status.SPEAKING && queued < sentences.size && queued < current + AHEAD) {
            val sentence = sentences[queued]
            tts.setSpeechRate(if (sentence.slow) rate * SLOW else rate)
            val params = Bundle()
            tts.speak(sentence.text, TextToSpeech.QUEUE_ADD, params, "$run:$queued")
            if (sentence.pause > 0) tts.playSilentUtterance(sentence.pause.toLong(), TextToSpeech.QUEUE_ADD, "$run:$queued:gap")
            queued += 1
        }
    }

    private fun parse(id: String): Pair<Int, Int>? {
        val parts = id.split(':')
        val owner = parts.getOrNull(0)?.toIntOrNull() ?: return null
        val index = parts.getOrNull(1)?.toIntOrNull() ?: return null
        return if (owner == run) Pair(index, parts.size) else null
    }

    private fun started(id: String) {
        val (index, parts) = parse(id) ?: return
        if (parts == 2) { current = index; notifyChanged() }
    }

    /** A sentence (or the pause after it) is over: the next comes, and at the end the reading is done. */
    private fun finished(id: String) {
        val (index, _) = parse(id) ?: return
        if (status != Status.SPEAKING) return
        val gapFollows = (sentences.getOrNull(index)?.pause ?: 0) > 0
        if (!id.endsWith(":gap") && gapFollows) return
        current = maxOf(current, index + 1)
        if (current >= sentences.size) { current = sentences.size - 1; finish(); return }
        fill()
    }

    fun pause() {
        if (status != Status.SPEAKING) return
        status = Status.PAUSED
        stopEngine()
        notifyChanged()
    }

    fun resume() {
        if (status != Status.PAUSED && status != Status.DONE) return
        if (status == Status.DONE) current = 0
        if (!takeFocus()) return
        status = Status.SPEAKING
        applyVoice()
        foreground()
        speakFrom(current)
    }

    fun seek(index: Int) {
        if (sentences.isEmpty()) return
        current = index.coerceIn(0, sentences.size - 1)
        if (status == Status.SPEAKING) speakFrom(current) else { if (status == Status.DONE) status = Status.PAUSED; notifyChanged() }
    }

    /** New speed, pitch or voice: the sentence being said starts again with them. */
    fun configure(voice: String?, speed: Float, tone: Float) {
        voiceName = voice; rate = speed; pitch = tone
        applyVoice()
        if (status == Status.SPEAKING) speakFrom(current)
    }

    /** Says one sentence in a voice, to hear it before choosing it; the reading, if any, is paused. */
    fun preview(text: String, voice: String?, lang: String, speed: Float, tone: Float) {
        pause()
        stopEngine()
        if (ownVoice(lang, voice)) {
            OwnVoice.play(context, listOf(Spoken(text, 0, false)), 0, speed, tone, onSentence = {}, onEnd = {}, onError = {})
            return
        }
        val tts = engine ?: return
        pick(lang, voice)?.let { try { tts.voice = it } catch (_: Exception) {} }
        tts.setPitch(tone)
        tts.setSpeechRate(speed)
        tts.speak(text, TextToSpeech.QUEUE_FLUSH, Bundle(), "preview")
    }

    // The sleep timer: the reading pauses (and keeps its place) when it runs out, for a reader who falls asleep.

    /** When the timer runs out, on `SystemClock.elapsedRealtime`, or 0 when none is set. */
    private var sleepAt = 0L
    /** Checks the clock again when it fires: a handler's clock stops while the phone sleeps, the real one does not. */
    private val sleepCheck = object : Runnable {
        override fun run() {
            if (sleepAt == 0L) return
            val left = sleepAt - SystemClock.elapsedRealtime()
            if (left > 0) { main.postDelayed(this, minOf(left, 60_000L)); return }
            sleepAt = 0L
            pause()
            notifyChanged()
        }
    }

    /** Sets the timer to `minutes` from now, or clears it with 0. */
    fun sleep(minutes: Int) {
        main.removeCallbacks(sleepCheck)
        sleepAt = if (minutes > 0) SystemClock.elapsedRealtime() + minutes * 60_000L else 0L
        if (sleepAt > 0) main.postDelayed(sleepCheck, minOf(minutes * 60_000L, 60_000L))
        notifyChanged()
    }

    /** Seconds until the timer runs out, or 0 when none is set. */
    fun sleepLeft(): Int = if (sleepAt == 0L) 0 else ((sleepAt - SystemClock.elapsedRealtime() + 999) / 1000).coerceAtLeast(1).toInt()

    fun stop() {
        main.removeCallbacks(sleepCheck)
        sleepAt = 0L
        stopEngine()
        status = Status.IDLE
        sentences = emptyList()
        releaseFocus()
        context.stopService(Intent(context, SpeechService::class.java))
        session?.isActive = false
    }

    private fun finish() {
        status = Status.DONE
        run += 1
        releaseFocus()
        notifyChanged()
    }

    private fun stopEngine() { run += 1; engine?.stop(); OwnVoice.stop() }

    // The sound: asked for like any player, so a call pauses the reading and a song does not play over it.

    private val audio get() = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager

    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
        main.post {
            when (change) {
                AudioManager.AUDIOFOCUS_LOSS -> { pausedForFocus = false; pause() }
                AudioManager.AUDIOFOCUS_LOSS_TRANSIENT, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> if (status == Status.SPEAKING) { pausedForFocus = true; pause() }
                AudioManager.AUDIOFOCUS_GAIN -> if (pausedForFocus) { pausedForFocus = false; resume() }
            }
        }
    }

    private val noisy = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) { if (intent.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) main.post { pause() } }
    }

    private fun takeFocus(): Boolean {
        val request = focus ?: AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setWillPauseWhenDucked(true)
            .setOnAudioFocusChangeListener(focusListener, main)
            .build().also { focus = it }
        val granted = audio.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        if (granted && !noisyRegistered) {
            context.registerReceiver(noisy, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY))
            noisyRegistered = true
        }
        return granted
    }

    private fun releaseFocus() {
        focus?.let { audio.abandonAudioFocusRequest(it) }
        if (noisyRegistered) { try { context.unregisterReceiver(noisy) } catch (_: Exception) {}; noisyRegistered = false }
    }

    // The notification, the lock screen and the headset buttons.

    fun mediaSession(): MediaSession = session ?: MediaSession(context, "Mino Reader").apply {
        setCallback(object : MediaSession.Callback() {
            override fun onPlay() { resume() }
            override fun onPause() { pause() }
            override fun onStop() { stop() }
            override fun onSkipToNext() { seek(current + 1) }
            override fun onSkipToPrevious() { seek(current - 1) }
        })
        session = this
    }

    private fun foreground() {
        val intent = Intent(context, SpeechService::class.java)
        if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
        notifyChanged()
    }

    private fun notifyChanged() {
        if (status == Status.IDLE) return
        val session = mediaSession()
        val playing = status == Status.SPEAKING
        session.setPlaybackState(PlaybackState.Builder()
            .setActions(PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_STOP or PlaybackState.ACTION_SKIP_TO_NEXT or PlaybackState.ACTION_SKIP_TO_PREVIOUS)
            .setState(if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED, PlaybackState.PLAYBACK_POSITION_UNKNOWN, 1f)
            .build())
        session.isActive = true
        SpeechService.update(context)
    }

    /** The notification's text: the document, and the sentence being said. */
    fun line(): Pair<String, String> = Pair(title, sentences.getOrNull(current)?.text ?: "")
}

/** Keeps Mino Reader alive while it reads aloud, and shows what it reads with buttons to pause, skip and stop. */
class SpeechService : Service() {
    companion object {
        private const val CHANNEL = "mino-reading-aloud"
        private const val ID = 4715
        private const val PAUSE = "app.mino.reader.speech.PAUSE"
        private const val PLAY = "app.mino.reader.speech.PLAY"
        private const val NEXT = "app.mino.reader.speech.NEXT"
        private const val PREVIOUS = "app.mino.reader.speech.PREVIOUS"
        private const val STOP = "app.mino.reader.speech.STOP"
        private var running: SpeechService? = null

        fun update(context: Context) { running?.show() }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = this
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(CHANNEL) == null) {
            val name = if (Locale.getDefault().language == "zh") "朗读" else "Reading Aloud"
            manager.createNotificationChannel(NotificationChannel(CHANNEL, name, NotificationManager.IMPORTANCE_LOW).apply { setShowBadge(false) })
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            PAUSE -> Speech.pause()
            PLAY -> Speech.resume()
            NEXT -> Speech.seek(Speech.current + 1)
            PREVIOUS -> Speech.seek(Speech.current - 1)
            STOP -> { Speech.stop(); return START_NOT_STICKY }
        }
        show()
        return START_NOT_STICKY
    }

    override fun onDestroy() { running = null; super.onDestroy() }

    private fun action(name: String): PendingIntent =
        PendingIntent.getService(this, name.hashCode(), Intent(this, SpeechService::class.java).setAction(name), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    private fun button(icon: Int, label: String, name: String) = Notification.Action.Builder(Icon.createWithResource(this, icon), label, action(name)).build()

    fun show() {
        if (Speech.status == Speech.Status.IDLE) return
        val zh = Locale.getDefault().language == "zh"
        val (title, sentence) = Speech.line()
        val playing = Speech.status == Speech.Status.SPEAKING
        val open = packageManager.getLaunchIntentForPackage(packageName)?.let { PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE) }
        @Suppress("DEPRECATION")
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else Notification.Builder(this)
        val notification = builder
            .setSmallIcon(android.R.drawable.ic_lock_silent_mode_off)
            .setContentTitle(title)
            .setContentText(sentence)
            .setSubText(Speech.sleepLeft().takeIf { it > 0 }?.let { left -> val minutes = (left + 59) / 60; if (zh) "$minutes 分钟后停止" else "Stops in $minutes min" })
            .setContentIntent(open)
            .setOngoing(playing)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(button(android.R.drawable.ic_media_previous, if (zh) "上一句" else "Previous", PREVIOUS))
            .addAction(if (playing) button(android.R.drawable.ic_media_pause, if (zh) "暂停" else "Pause", PAUSE) else button(android.R.drawable.ic_media_play, if (zh) "继续" else "Play", PLAY))
            .addAction(button(android.R.drawable.ic_media_next, if (zh) "下一句" else "Next", NEXT))
            .addAction(button(android.R.drawable.ic_menu_close_clear_cancel, if (zh) "停止" else "Stop", STOP))
            .setStyle(Notification.MediaStyle().setMediaSession(Speech.mediaSession().sessionToken).setShowActionsInCompactView(0, 1, 2))
            .build()
        if (Build.VERSION.SDK_INT >= 29) startForeground(ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK) else startForeground(ID, notification)
    }
}
