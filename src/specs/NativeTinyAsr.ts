import type {TurboModule} from 'react-native';
import {Platform, TurboModuleRegistry} from 'react-native';

/**
 * On-device TinyASR speech recognition (Android only; the module reports
 * `isAvailable() === false` where the native library was not built in).
 *
 * Lifecycle: `load` once with the paths of the downloaded model files, then any
 * number of `transcribe` calls, then `release`. The native side owns the model
 * handle between `load` and `release`; everything is serialised on one thread,
 * so callers need not synchronise.
 *
 * Audio is signed 16-bit little-endian PCM, mono, 16 kHz (the pcm-stream capture
 * format), passed as a base64 string. The engine returns the recognized text.
 */
export interface Spec extends TurboModule {
  /** True when the native library is built into this APK and can be loaded. */
  isAvailable(): Promise<boolean>;
  /**
   * Decompress a gzipped file to `destPath`. Pure JVM work (java.util.zip),
   * independent of the native recognizer: it works even when `isAvailable()`
   * is false, so a model pack can still be downloaded on any Android build.
   */
  gunzip(srcPath: string, destPath: string): Promise<void>;
  /**
   * Load the recognizer. All paths are absolute file paths to already-downloaded
   * files; `paraPath` may be an empty string to skip paragraph formatting.
   * Rejects if any file is missing or unreadable.
   */
  load(
    asrPath: string,
    vadPath: string,
    lidPath: string,
    paraPath: string,
  ): Promise<void>;
  /**
   * Recognize one recording. `pcmBase64` is base64-encoded signed 16-bit LE mono
   * 16 kHz PCM. Pass an empty `lang` to let tinylid detect the language (falling
   * back to Russian); otherwise `lang` is an ISO 639-1 code the model knows.
   * `contextTitle` biases recognition toward the words of the active chat title
   * (empty disables biasing). Rejects if the engine is not loaded.
   */
  transcribe(
    pcmBase64: string,
    lang: string,
    contextTitle: string,
  ): Promise<string>;
  /** Ask an in-flight `transcribe` to stop as soon as it observes the flag. */
  cancel(): Promise<void>;
  /** Free the model handle. Safe to call when nothing is loaded. */
  release(): Promise<void>;
  /**
   * Start a live streaming session. `lang` is the one language to recognize
   * (empty falls back to Russian — a session needs its language before any
   * audio arrives, so tinylid cannot pick it here). Rejects if the engine is
   * not loaded or a session is already open.
   */
  sessionNew(lang: string): Promise<void>;
  /**
   * Feed one chunk of base64-encoded signed 16-bit LE mono 16 kHz PCM to the
   * open session. Resolves with the JSON event array the engine emitted for
   * this chunk (`commit` / `replace` / `partial` / `eou`; `[]` when nothing).
   */
  sessionPush(pcmBase64: string): Promise<string>;
  /**
   * End the open session and resolve with its final JSON event array (the last
   * `commit`s, plus a `replace` re-decode when paragraph formatting is on).
   */
  sessionFinish(): Promise<string>;
  /** Free the open session without finishing it. Safe when none is open. */
  sessionFree(): Promise<void>;
  /**
   * Bias the open session toward raw text (chat title, description, caption).
   * `score` <= 0 uses the engine default. Any of the strings may be empty.
   */
  sessionSetContext(
    title: string,
    description: string,
    caption: string,
    score: number,
  ): Promise<void>;
}

// Android-only: on iOS the module is not registered, so resolve to null and
// let the engine report unavailable (whisper keeps working there).
const NativeTinyAsr: Spec | null =
  Platform.OS === 'android'
    ? TurboModuleRegistry.getEnforcing<Spec>('TinyAsr')
    : null;

export default NativeTinyAsr;
