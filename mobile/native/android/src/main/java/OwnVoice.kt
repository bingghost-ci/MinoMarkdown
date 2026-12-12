// Mino Reader's own voice (T149): the Matcha zh-en model (Apache-2.0) run on the phone by sherpa-onnx v1.13.8 (its
// English words said through espeak-ng, as the model was trained), in place of
// the system engine, whose Chinese voices sound mechanical. One worker thread loads the model and makes the audio a
// couple of sentences ahead; one player thread writes it to an AudioTrack. Starting again (a jump, a new speed, a
// pause) makes the threads of the last start stop within a tenth of a second. The model (about 230 MB in memory) is
// let go a few minutes after the reading stops.

package app.mino.reader.device

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.media.PlaybackParams
import android.os.Handler
import android.os.Looper
import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.OfflineTtsMatchaModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import java.io.File
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

object OwnVoice {
    /** The name the page knows this voice by, among the system's. */
    const val NAME = "mino:matcha-zh-en"
    private const val DIR = "speech/matcha-zh-en"
    /** Chosen by ear on a Pixel 6 (2026-12-12): a little less random than the model's own prosody, a little slower,
     *  and longer pauses at punctuation. */
    private const val NOISE = 0.8f
    private const val PACE = 1.08f
    private const val SILENCE = 0.5f
    /** A heading is said this much slower than the text. */
    private const val SLOW = 0.9f
    /** Sentences made ahead of the one heard: the next is ready when this one ends, and a jump wastes little. */
    private const val AHEAD = 2
    /** The player writes this many seconds at a time, so a new start silences the old one at once. */
    private const val SLICE_SECONDS = 0.1
    private const val RELEASE_AFTER_MS = 3 * 60 * 1000L

    /**
     * Letters as a Chinese reader says them. The page spells an abbreviation in a Chinese sentence letter by letter
     * (AI → A I); said with the English lexicon the letters come out blurred in this mostly Chinese voice, so in a
     * sentence with Chinese they are said with these characters instead (A I → 诶爱).
     */
    private val LETTERS = mapOf(
        'A' to "诶", 'B' to "必", 'C' to "西", 'D' to "迪", 'E' to "伊", 'F' to "艾弗", 'G' to "吉", 'H' to "艾尺",
        'I' to "爱", 'J' to "杰", 'K' to "开", 'L' to "艾勒", 'M' to "艾姆", 'N' to "恩", 'O' to "欧", 'P' to "皮",
        'Q' to "丘", 'R' to "阿尔", 'S' to "艾斯", 'T' to "提", 'U' to "优", 'V' to "维", 'W' to "达不溜",
        'X' to "艾克斯", 'Y' to "歪", 'Z' to "贼德",
    )
    private val SPELLED = Regex("\\b[A-Z](?: [A-Z])*\\b")
    private val CHINESE = Regex("[\\u3400-\\u9fff]")

    fun said(text: String): String =
        if (!CHINESE.containsMatchIn(text)) text
        else SPELLED.replace(text) { match -> match.value.filter { it != ' ' }.map { LETTERS.getValue(it) }.joinToString("") }

    private class Chunk(val index: Int, val samples: FloatArray?)

    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor { Thread(it, "mino-voice").apply { priority = Thread.NORM_PRIORITY - 1 } }
    private var model: OfflineTts? = null
    /** Bumped by every start and stop: a thread whose number is no longer this one ends. */
    @Volatile private var token = 0
    @Volatile private var idle = true
    private val release = Runnable { worker.execute { if (idle) { model?.release(); model = null } } }

    fun available(context: Context): Boolean =
        try { context.assets.list(DIR)?.contains("model.onnx") == true } catch (_: Exception) { false }

    /**
     * espeak-ng, which says the English words, reads its data from files, not from the APK: it is copied out once per
     * install or update (about 18 MB) into the app's own folder.
     */
    private fun espeakData(context: Context): String {
        val target = File(context.filesDir, "speech/espeak-ng-data")
        val stamp = File(target, ".installed")
        val installed = context.packageManager.getPackageInfo(context.packageName, 0).lastUpdateTime.toString()
        if (stamp.isFile && stamp.readText() == installed) return target.path
        target.deleteRecursively()
        copyAssets(context, "$DIR/espeak-ng-data", target)
        stamp.writeText(installed)
        return target.path
    }

    private fun copyAssets(context: Context, from: String, to: File) {
        val names = context.assets.list(from) ?: emptyArray()
        if (names.isEmpty()) {
            to.parentFile?.mkdirs()
            context.assets.open(from).use { input -> to.outputStream().use { input.copyTo(it) } }
            return
        }
        to.mkdirs()
        for (name in names) copyAssets(context, "$from/$name", File(to, name))
    }

    private fun load(context: Context): OfflineTts = model ?: OfflineTts(
        context.assets,
        OfflineTtsConfig(
            model = OfflineTtsModelConfig(
                matcha = OfflineTtsMatchaModelConfig(
                    acousticModel = "$DIR/model.onnx", vocoder = "$DIR/vocoder.onnx",
                    lexicon = "$DIR/lexicon.txt", tokens = "$DIR/tokens.txt", dataDir = espeakData(context),
                    noiseScale = NOISE, lengthScale = 1.0f,
                ),
                numThreads = 2, provider = "cpu",
            ),
            ruleFsts = "$DIR/phone-zh.fst,$DIR/date-zh.fst,$DIR/number-zh.fst",
            maxNumSentences = 1, silenceScale = SILENCE,
        ),
    ).also { model = it }

    /**
     * Reads `sentences` from `from` at `rate` (1 is the voice's own pace) and `pitch`. `onSentence` is told, on the
     * main thread, when each begins to be heard, `onEnd` after the last, `onError` if the model cannot be used.
     */
    fun play(context: Context, sentences: List<Spoken>, from: Int, rate: Float, pitch: Float,
             onSentence: (Int) -> Unit, onEnd: () -> Unit, onError: () -> Unit) {
        val mine = ++token
        idle = false
        main.removeCallbacks(release)
        val ready = ArrayBlockingQueue<Chunk>(AHEAD)
        fun offer(chunk: Chunk) { while (token == mine && !ready.offer(chunk, 50, TimeUnit.MILLISECONDS)) { /* wait for room */ } }

        worker.execute {
            try {
                val tts = load(context)
                for (index in from until sentences.size) {
                    if (token != mine) return@execute
                    val sentence = sentences[index]
                    // The model reads `1 / speed` as its pace; at exactly 1 it would use its configured one instead.
                    val speed = (rate * (if (sentence.slow) SLOW else 1f) / PACE).let { if (it == 1f) 1.0001f else it }
                    val audio = tts.generate(said(sentence.text), 0, speed)
                    val gap = (audio.sampleRate * sentence.pause / 1000)
                    offer(Chunk(index, audio.samples + FloatArray(gap)))
                }
                offer(Chunk(-1, null))
            } catch (error: Throwable) {
                if (token == mine) main.post(onError)
            }
        }

        Thread({
            var track: AudioTrack? = null
            var frames = 0L
            try {
                while (token == mine) {
                    val chunk = ready.poll(50, TimeUnit.MILLISECONDS) ?: continue
                    val samples = chunk.samples
                    if (samples == null) {
                        // Let what is in the track be heard, then say the reading is over.
                        track?.let { drain(it, frames, mine) }
                        if (token == mine) main.post(onEnd)
                        break
                    }
                    val output = track ?: open(model?.sampleRate() ?: 16000, pitch).also { track = it }
                    main.post { if (token == mine) onSentence(chunk.index) }
                    write(output, samples, mine)
                    frames += samples.size
                }
            } catch (_: Throwable) {
                if (token == mine) main.post(onError)
            } finally {
                track?.run { try { pause(); flush(); release() } catch (_: Exception) {} }
            }
        }, "mino-voice-player").start()
    }

    private fun open(sampleRate: Int, pitch: Float): AudioTrack {
        val minimum = AudioTrack.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_FLOAT)
        val track = AudioTrack.Builder()
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setAudioFormat(AudioFormat.Builder().setSampleRate(sampleRate).setEncoding(AudioFormat.ENCODING_PCM_FLOAT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
            .setTransferMode(AudioTrack.MODE_STREAM)
            .setBufferSizeInBytes(maxOf(minimum, sampleRate * 4 / 5))
            .build()
        if (pitch != 1f) try { track.playbackParams = PlaybackParams().setPitch(pitch).setSpeed(1f) } catch (_: Exception) {}
        track.play()
        return track
    }

    /** Writes a slice at a time, so that a new start is heard at once instead of after the whole sentence. */
    private fun write(track: AudioTrack, samples: FloatArray, mine: Int) {
        val slice = (track.sampleRate * SLICE_SECONDS).toInt()
        var at = 0
        while (at < samples.size && token == mine) {
            val written = track.write(samples, at, minOf(slice, samples.size - at), AudioTrack.WRITE_BLOCKING)
            if (written < 0) throw IllegalStateException("AudioTrack write $written")
            at += written
        }
    }

    /** Waits until every frame written has been heard (or a few seconds, should the track stall). */
    private fun drain(track: AudioTrack, frames: Long, mine: Int) {
        val until = System.currentTimeMillis() + 5000
        while (token == mine && (track.playbackHeadPosition.toLong() and 0xffffffffL) < frames && System.currentTimeMillis() < until) Thread.sleep(50)
    }

    /** Stops what is heard; the model stays loaded for a while, in case the reading goes on. */
    fun stop() {
        token += 1
        idle = true
        main.removeCallbacks(release)
        main.postDelayed(release, RELEASE_AFTER_MS)
    }
}
