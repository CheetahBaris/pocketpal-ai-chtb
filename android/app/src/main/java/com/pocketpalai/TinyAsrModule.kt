package com.pocketpal

import android.util.Base64
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.annotations.ReactModule
import com.pocketpal.specs.NativeTinyAsrSpec
import org.json.JSONObject
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.concurrent.Executors
import java.util.zip.GZIPInputStream

/**
 * Kotlin side of the TinyASR speech engine. The JNI implementation lives in
 * jni/src/tinyasr/tinyasr_jni.cpp and is linked into libappmodules.so, which
 * SoLoader already maps — so there is no System.loadLibrary here.
 *
 * The native model handle is expensive (~100 MB resident), so it is loaded once
 * and reused across transcribe calls. Everything that touches the handle runs on
 * a single background thread, which both keeps it off the JS thread and
 * serialises load/transcribe/release so the native pointer can never be freed
 * while a transcription is using it. `cancel` only flips a native atomic and is
 * the one method safe to run on the calling (JS) thread.
 */
@ReactModule(name = NativeTinyAsrSpec.NAME)
class TinyAsrModule(reactContext: ReactApplicationContext) :
  NativeTinyAsrSpec(reactContext) {

  private val executor = Executors.newSingleThreadExecutor { r ->
    Thread(r, "TinyAsr").apply { isDaemon = true }
  }

  // Guards `handle` so cancel (JS thread) never observes it mid-swap and never
  // hands a freed pointer to nativeCancel.
  private val lock = Any()
  private var handle: Long = 0L

  override fun getName(): String = NativeTinyAsrSpec.NAME

  // JNI implementations in jni/src/tinyasr/tinyasr_jni.cpp (Java_com_pocketpal_TinyAsrModule_*).
  private external fun nativeIsAvailable(): Boolean

  private external fun nativeLoad(
    asrPath: String,
    vadPath: String,
    lidPath: String,
    paraPath: String
  ): Long

  private external fun nativeTranscribe(handle: Long, pcm: ByteArray, lang: String, contextTitle: String): String

  private external fun nativeCancel(handle: Long)

  private external fun nativeSessionNew(handle: Long, lang: String)

  private external fun nativeSessionPush(handle: Long, pcm: ByteArray): String

  private external fun nativeSessionFinish(handle: Long): String

  private external fun nativeSessionFree(handle: Long)

  private external fun nativeSessionSetContext(
    handle: Long,
    title: String,
    description: String,
    caption: String,
    score: Float
  )

  private external fun nativeRelease(handle: Long)

  override fun isAvailable(promise: Promise) {
    val available = try {
      nativeIsAvailable()
    } catch (_: UnsatisfiedLinkError) {
      false
    }
    promise.resolve(available)
  }

  // Model-pack download helper: pure JVM, no native recognizer involved, so
  // it works even when nativeIsAvailable() is false. Queued behind the
  // single-thread executor to keep large decompressions off the JS thread.
  override fun gunzip(srcPath: String, destPath: String, promise: Promise) {
    executor.execute {
      try {
        FileInputStream(srcPath).use { input ->
          GZIPInputStream(input).use { gzip ->
            FileOutputStream(destPath).use { output ->
              gzip.copyTo(output)
            }
          }
        }
        promise.resolve(null)
      } catch (e: Throwable) {
        promise.reject(e)
      }
    }
  }

  override fun load(
    asrPath: String,
    vadPath: String,
    lidPath: String,
    paraPath: String,
    promise: Promise
  ) {
    executor.execute {
      try {
        // Drop the previous model before allocating the next so two ~100 MB
        // recognizers are never resident at the same time.
        val previous = synchronized(lock) {
          val old = handle
          handle = 0L
          old
        }
        if (previous != 0L) {
          nativeRelease(previous)
        }
        val h = nativeLoad(asrPath, vadPath, lidPath, paraPath)
        synchronized(lock) {
          handle = h
        }
        promise.resolve(null)
      } catch (e: Throwable) {
        promise.reject(e)
      }
    }
  }

  override fun transcribe(pcmBase64: String, lang: String, contextTitle: String, promise: Promise) {
    executor.execute {
      // Read the handle inside the executor task so it is serialised with
      // load/release and can never be a stale (already-freed) pointer.
      val h = synchronized(lock) { handle }
      if (h == 0L) {
        promise.reject(IllegalStateException("TinyASR engine is not loaded"))
        return@execute
      }
      try {
        val pcm = Base64.decode(pcmBase64, Base64.DEFAULT)
        val json = nativeTranscribe(h, pcm, lang, contextTitle)
        promise.resolve(flattenPieces(json))
      } catch (e: Throwable) {
        promise.reject(e)
      }
    }
  }

  // ---- Live streaming sessions (T6) ----
  // The session lives inside the native model handle and is serialised on this
  // same executor, so it can never outlive the handle or race with load/release.

  override fun sessionNew(lang: String, promise: Promise) {
    executor.execute {
      val h = synchronized(lock) { handle }
      if (h == 0L) {
        promise.reject(IllegalStateException("TinyASR engine is not loaded"))
        return@execute
      }
      try {
        nativeSessionNew(h, lang)
        promise.resolve(null)
      } catch (e: Throwable) {
        promise.reject(e)
      }
    }
  }

  override fun sessionPush(pcmBase64: String, promise: Promise) {
    executor.execute {
      val h = synchronized(lock) { handle }
      if (h == 0L) {
        promise.reject(IllegalStateException("TinyASR engine is not loaded"))
        return@execute
      }
      try {
        val pcm = Base64.decode(pcmBase64, Base64.DEFAULT)
        promise.resolve(nativeSessionPush(h, pcm))
      } catch (e: Throwable) {
        promise.reject(e)
      }
    }
  }

  override fun sessionFinish(promise: Promise) {
    executor.execute {
      val h = synchronized(lock) { handle }
      if (h == 0L) {
        promise.reject(IllegalStateException("TinyASR engine is not loaded"))
        return@execute
      }
      try {
        promise.resolve(nativeSessionFinish(h))
      } catch (e: Throwable) {
        promise.reject(e)
      }
    }
  }

  override fun sessionFree(promise: Promise) {
    executor.execute {
      val h = synchronized(lock) { handle }
      if (h != 0L) {
        nativeSessionFree(h)
      }
      promise.resolve(null)
    }
  }

  override fun sessionSetContext(
    title: String,
    description: String,
    caption: String,
    score: Double,
    promise: Promise
  ) {
    executor.execute {
      val h = synchronized(lock) { handle }
      if (h != 0L) {
        nativeSessionSetContext(h, title, description, caption, score.toFloat())
      }
      promise.resolve(null)
    }
  }

  override fun cancel(promise: Promise) {
    val h = synchronized(lock) { handle }
    if (h != 0L) {
      nativeCancel(h)
    }
    promise.resolve(null)
  }

  override fun release(promise: Promise) {
    executor.execute {
      val h = synchronized(lock) {
        val old = handle
        handle = 0L
        old
      }
      if (h != 0L) {
        nativeRelease(h)
      }
      promise.resolve(null)
    }
  }

  override fun onCatalystInstanceDestroy() {
    super.onCatalystInstanceDestroy()
    // Queue the release behind any in-flight transcription (single-thread FIFO),
    // then stop accepting new work. shutdown() lets the queued release run.
    executor.execute {
      val h = synchronized(lock) {
        val old = handle
        handle = 0L
        old
      }
      if (h != 0L) {
        nativeRelease(h)
      }
    }
    executor.shutdown()
  }

  /**
   * Flatten the engine's `{"pieces":[[{"text","start","end"},...],...]}` result
   * into one string. The native layer emits valid JSON (no string surgery on its
   * side); here we just concatenate the recognized segments.
   */
  private fun flattenPieces(json: String): String {
    val out = StringBuilder()
    val pieces = JSONObject(json).optJSONArray("pieces") ?: return out.toString()
    for (i in 0 until pieces.length()) {
      val segment = pieces.optJSONArray(i) ?: continue
      for (j in 0 until segment.length()) {
        val piece = segment.optJSONObject(j) ?: continue
        val text = piece.optString("text", "").trim()
        if (text.isNotEmpty()) {
          if (out.isNotEmpty()) {
            out.append(' ')
          }
          out.append(text)
        }
      }
    }
    return out.toString()
  }
}