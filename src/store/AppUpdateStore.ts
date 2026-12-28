import * as RNFS from '@dr.pogodin/react-native-fs';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {makeAutoObservable, runInAction} from 'mobx';
import DeviceInfo from 'react-native-device-info';
import {Platform} from 'react-native';

import {RELEASES_API_URL} from '../config/urls';
import {
  isNewerVersion,
  pickUpdateCandidate,
  UpdateCandidate,
} from '../utils/appUpdate';
import NativeDownloadModule from '../specs/NativeDownloadModule';

const PENDING_CHANGELOG_KEY = 'app-update-pending-changelog';
const TO_FILE = `${RNFS.CachesDirectoryPath}/pocketpal-update.apk`;

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'error';

class AppUpdateStore {
  status: UpdateStatus = 'idle';
  updateInfo: UpdateCandidate | null = null;
  progress = 0;
  lastError: string | null = null;
  pendingChangelog: string | null = null;

  private downloadJobId: number | null = null;

  constructor() {
    makeAutoObservable(this);
  }

  /**
   * Checks the fork's GitHub Releases for a newer APK version.
   * Returns true when a newer update is available. Failures are silent.
   */
  async checkForUpdate(): Promise<boolean> {
    if (Platform.OS !== 'android') {
      return false;
    }
    if (this.status === 'checking' || this.status === 'downloading') {
      return false;
    }

    this.status = 'checking';
    this.lastError = null;

    try {
      const res = await fetch(RELEASES_API_URL, {
        headers: {Accept: 'application/vnd.github+json'},
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const candidate = pickUpdateCandidate(await res.json());

      if (
        !candidate ||
        !isNewerVersion(candidate.version, DeviceInfo.getVersion())
      ) {
        this.status = 'idle';
        return false;
      }

      this.updateInfo = candidate;
      this.status = 'available';
      return true;
    } catch (error) {
      this.lastError =
        error instanceof Error ? error.message : 'Update check failed';
      this.status = 'idle';
      return false;
    }
  }

  /**
   * Downloads the update APK and launches the system installer.
   */
  async startDownload(): Promise<void> {
    // 'error' is allowed so the dialog's Retry can restart the download.
    if (
      (this.status !== 'available' && this.status !== 'error') ||
      !this.updateInfo
    ) {
      return;
    }

    this.status = 'downloading';
    this.progress = 0;

    let jobId: number | null = null;
    try {
      // Remove a stale file from a previous attempt.
      await RNFS.unlink(TO_FILE).catch(() => {});

      const job = RNFS.downloadFile({
        fromUrl: this.updateInfo.downloadUrl,
        toFile: TO_FILE,
        background: false,
        discretionary: false,
        progressInterval: 1000,
        progress: res => {
          if (res.contentLength > 0) {
            runInAction(() => {
              this.progress = Math.min(
                99,
                Math.round((res.bytesWritten / res.contentLength) * 100),
              );
            });
          }
        },
      });
      jobId = job.jobId;
      this.downloadJobId = jobId;

      const res = await job.promise;
      // A stale promise from a cancelled/restarted job must not touch state.
      if (this.downloadJobId !== jobId) {
        return;
      }
      this.downloadJobId = null;

      if (res.statusCode !== 200) {
        await RNFS.unlink(TO_FILE).catch(() => {});
        this.status = 'error';
        this.lastError = `HTTP ${res.statusCode}`;
        return;
      }

      await NativeDownloadModule.installApk(TO_FILE);
      // Persist the changelog so the next launch can show "What's New".
      const installed = this.updateInfo;
      if (installed?.changelog) {
        AsyncStorage.setItem(
          PENDING_CHANGELOG_KEY,
          JSON.stringify({
            version: installed.version,
            changelog: installed.changelog,
          }),
        ).catch(() => {});
      }
      // Cancel may have landed while the installer was opening.
      if (this.status === 'downloading') {
        this.status = 'idle';
        this.updateInfo = null;
        this.progress = 0;
      }
    } catch (error) {
      // Same identity guard: never overwrite a cancelled or restarted job.
      if (this.downloadJobId !== jobId) {
        return;
      }
      this.downloadJobId = null;
      await RNFS.unlink(TO_FILE).catch(() => {});
      this.status = 'error';
      this.lastError =
        error instanceof Error ? error.message : 'Download failed';
    }
  }

  /**
   * Aborts an in-progress download and deletes the partial file.
   */
  cancelDownload(): void {
    if (this.status !== 'downloading') {
      return;
    }
    if (this.downloadJobId !== null) {
      RNFS.stopDownload(this.downloadJobId);
      this.downloadJobId = null;
    }
    RNFS.unlink(TO_FILE).catch(() => {});
    this.status = 'available';
    this.progress = 0;
  }

  /**
   * Closes the update dialog without updating.
   */
  dismiss(): void {
    this.status = 'idle';
    this.updateInfo = null;
    this.progress = 0;
  }

  /**
   * Shows the changelog saved by the last successful install, once, on the
   * next launch. Corrupt entries are dropped silently.
   */
  async loadPendingChangelog(): Promise<void> {
    if (Platform.OS !== 'android') {
      return;
    }
    try {
      const raw = await AsyncStorage.getItem(PENDING_CHANGELOG_KEY);
      if (!raw) {
        return;
      }
      const parsed = JSON.parse(raw) as {changelog?: unknown};
      if (typeof parsed?.changelog === 'string' && parsed.changelog) {
        this.pendingChangelog = parsed.changelog;
      } else {
        await AsyncStorage.removeItem(PENDING_CHANGELOG_KEY);
      }
    } catch {
      AsyncStorage.removeItem(PENDING_CHANGELOG_KEY).catch(() => {});
    }
  }

  /**
   * Closes the post-update "What's New" dialog.
   */
  dismissWhatsNew(): void {
    this.pendingChangelog = null;
    AsyncStorage.removeItem(PENDING_CHANGELOG_KEY).catch(() => {});
  }
}

export const appUpdateStore = new AppUpdateStore();
