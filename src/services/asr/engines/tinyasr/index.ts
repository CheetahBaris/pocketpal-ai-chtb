import {Platform} from 'react-native';

import * as RNFS from '@dr.pogodin/react-native-fs';

import NativeTinyAsr from '../../../../specs/NativeTinyAsr';
import {
  ASR_PARENT_SUBDIR,
  ASR_TINYASR_BASE_URL,
  ASR_TINYASR_PACK,
  ASR_TINYASR_PACK_VERSION,
  ASR_VERSION_SENTINEL_FILENAME,
} from '../../constants';
import type {
  AsrEngine,
  AsrProgressCallback,
  AsrTier,
  AsrTranscript,
} from '../../types';

const PACK_SUBDIR = 'tinyasr';

/**
 * TinyASR engine (Android only; elsewhere, and on APKs without the built-in
 * static library, every method reports unavailable and whisper keeps working).
 *
 * The whole language pack is ONE on-disk install under `asr/tinyasr/` — the
 * `tier` arguments of the AsrEngine methods are ignored because TinyASR has no
 * tiers. Each file downloads gzipped from HuggingFace, is decompressed in
 * place by the native module's `gunzip` (pure JVM, no recognizer needed), and
 * the gz copy is removed. As with whisper, the version sentinel is the FINAL
 * disk write, so an interrupted download never reports installed.
 *
 * Transcription runs on the native module's single background thread. The JS
 * side only tracks which files the loaded handle came from and reloads if the
 * pack is reinstalled underneath it.
 */
export class TinyAsrEngine implements AsrEngine {
  private loading: {key: string; promise: Promise<void>} | null = null;
  private loadedKey: string | null = null;

  /** True when the native library is built into this APK (Android builds). */
  async isAvailable(): Promise<boolean> {
    if (Platform.OS !== 'android' || !NativeTinyAsr) {
      return false;
    }
    try {
      return await NativeTinyAsr.isAvailable();
    } catch (err) {
      console.warn('[TinyAsrEngine] isAvailable check failed:', err);
      return false;
    }
  }

  private getPackDir(): string {
    return `${RNFS.DocumentDirectoryPath}/${ASR_PARENT_SUBDIR}/${PACK_SUBDIR}`;
  }

  private getPath(filename: string): string {
    return `${this.getPackDir()}/${filename}`;
  }

  private getSentinelPath(): string {
    return `${this.getPackDir()}/${ASR_VERSION_SENTINEL_FILENAME}`;
  }

  private requireModule(): NonNullable<typeof NativeTinyAsr> {
    if (!NativeTinyAsr) {
      throw new Error('TinyASR native module unavailable');
    }
    return NativeTinyAsr;
  }

  async isInstalled(): Promise<boolean> {
    try {
      for (const file of ASR_TINYASR_PACK.files) {
        if (!(await RNFS.exists(this.getPath(file.filename)))) {
          return false;
        }
      }
      const raw = await RNFS.readFile(this.getSentinelPath());
      const parsed = JSON.parse(raw) as {version?: unknown};
      return parsed.version === ASR_TINYASR_PACK_VERSION;
    } catch (err) {
      console.warn('[TinyAsrEngine] isInstalled check failed:', err);
      return false;
    }
  }

  /** Drops a stale (old-version or half-written) pack dir. Idempotent. */
  async reclaimLegacySpace(): Promise<void> {
    if (await this.isInstalled()) {
      return;
    }
    const packDir = this.getPackDir();
    if (await RNFS.exists(packDir)) {
      await RNFS.unlink(packDir).catch(() => {});
    }
  }

  async downloadModel(
    _tier: AsrTier,
    onProgress?: AsrProgressCallback,
  ): Promise<void> {
    const native = this.requireModule();
    const packDir = this.getPackDir();
    // RNFS ignores NSURLIsExcludedFromBackupKey on Android; the Android
    // exclusion lives in backup_rules XML (same as the whisper engine).
    await RNFS.mkdir(packDir, {NSURLIsExcludedFromBackupKey: true});

    const totalBytes = ASR_TINYASR_PACK.files.reduce(
      (sum, file) => sum + file.bytes,
      0,
    );
    let completedBytes = 0;
    try {
      for (const file of ASR_TINYASR_PACK.files) {
        const gzPath = `${this.getPath(file.filename)}.gz`;
        const result = await RNFS.downloadFile({
          fromUrl: `${ASR_TINYASR_BASE_URL}/${file.remotePath}`,
          toFile: gzPath,
          background: false,
          discretionary: false,
          cacheable: false,
          progressInterval: 500,
          progress: res => {
            if (!onProgress) {
              return;
            }
            const contentLength = res.contentLength || file.bytes;
            onProgress(
              Math.min(
                1,
                (completedBytes + Math.min(res.bytesWritten, contentLength)) /
                  totalBytes,
              ),
            );
          },
        }).promise;

        if (result.statusCode !== 200) {
          throw new Error(
            `Failed to download ${file.remotePath}: HTTP ${result.statusCode}`,
          );
        }
        await native.gunzip(gzPath, this.getPath(file.filename));
        await RNFS.unlink(gzPath);
        completedBytes += file.bytes;
        onProgress?.(Math.min(1, completedBytes / totalBytes));
      }

      // Version sentinel is the FINAL disk write: if the process is killed
      // before this, isInstalled() reports false and the download is cleanly
      // redone — an interrupted install never looks installed.
      await RNFS.writeFile(
        this.getSentinelPath(),
        JSON.stringify({version: ASR_TINYASR_PACK_VERSION}),
      );

      onProgress?.(1);
    } catch (err) {
      try {
        if (await RNFS.exists(packDir)) {
          await RNFS.unlink(packDir);
        }
      } catch (cleanupErr) {
        console.warn(
          '[TinyAsrEngine] partial-download cleanup failed:',
          cleanupErr,
        );
      }
      throw err;
    }
  }

  async deleteModel(): Promise<void> {
    try {
      await this.release();
      const packDir = this.getPackDir();
      if (await RNFS.exists(packDir)) {
        await RNFS.unlink(packDir);
      }
    } catch (err) {
      console.warn('[TinyAsrEngine] deleteModel failed:', err);
    }
  }

  /** Identity of the files the native handle was loaded from. */
  private getLoadKey(): string {
    return `${ASR_TINYASR_PACK_VERSION}:${ASR_TINYASR_PACK.files
      .map(file => this.getPath(file.filename))
      .join('|')}`;
  }

  /** Loads the pack unless it is already loaded (or loading) from these files. */
  private ensureLoaded(): Promise<void> {
    const key = this.getLoadKey();
    if (this.loadedKey === key) {
      return Promise.resolve();
    }
    if (this.loading?.key === key) {
      return this.loading.promise;
    }
    const native = this.requireModule();
    const promise = (async () => {
      const [asr, vad, lid, para] = ASR_TINYASR_PACK.files;
      await native.load(
        this.getPath(asr.filename),
        this.getPath(vad.filename),
        this.getPath(lid.filename),
        this.getPath(para.filename),
      );
      this.loadedKey = key;
    })();
    const loading = {key, promise};
    this.loading = loading;
    promise
      .finally(() => {
        if (this.loading === loading) {
          this.loading = null;
        }
      })
      .catch(() => {});
    return promise;
  }

  /** Loads the pack ahead of the first transcription. */
  async preload(): Promise<void> {
    await this.ensureLoaded();
  }

  async transcribe(
    pcmBase64Int16: string,
    opts: {tier: AsrTier; language?: string; prompt?: string},
  ): Promise<AsrTranscript> {
    // `tier` and `prompt` are whisper-specific and ignored here.
    await this.ensureLoaded();
    const native = this.requireModule();
    // Empty lang lets tinylid pick {ru, en, uk} from the recording, falling
    // back to Russian.
    const text = await native.transcribe(pcmBase64Int16, opts.language ?? '');
    // The native v1 API does not surface which language tinylid picked, so an
    // auto-detected decode reports ''.
    return {text, language: ''};
  }

  async cancelTranscription(): Promise<void> {
    await NativeTinyAsr?.cancel();
  }

  /** Frees the native model handle. Safe to call when nothing is loaded. */
  async release(): Promise<void> {
    this.loading = null;
    this.loadedKey = null;
    await NativeTinyAsr?.release().catch(err => {
      console.warn('[TinyAsrEngine] release failed:', err);
    });
  }
}

export const tinyAsrEngine = new TinyAsrEngine();
