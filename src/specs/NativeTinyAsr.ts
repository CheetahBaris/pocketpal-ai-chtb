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
   * Rejects if the engine is not loaded.
   */
  transcribe(pcmBase64: string, lang: string): Promise<string>;
  /** Ask an in-flight `transcribe` to stop as soon as it observes the flag. */
  cancel(): Promise<void>;
  /** Free the model handle. Safe to call when nothing is loaded. */
  release(): Promise<void>;
}

// Android-only: on iOS the module is not registered, so resolve to null and
// let the engine report unavailable (whisper keeps working there).
const NativeTinyAsr: Spec | null =
  Platform.OS === 'android'
    ? TurboModuleRegistry.getEnforcing<Spec>('TinyAsr')
    : null;

export default NativeTinyAsr;
