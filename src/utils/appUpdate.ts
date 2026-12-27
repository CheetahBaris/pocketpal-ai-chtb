export interface UpdateCandidate {
  version: string;
  downloadUrl: string;
  tagName: string;
}

const DEBUG_APK_ASSET = /^PocketPal-(\d+\.\d+\.\d+)-debug\.apk$/;

/** Extracts the semver from a fork release asset name, or null for anything else. */
export function parseReleaseVersion(assetName: string): string | null {
  const match = DEBUG_APK_ASSET.exec(assetName);
  return match ? match[1] : null;
}

/** Numeric per-segment comparison; a missing trailing segment counts as 0. */
export function isNewerVersion(remote: string, local: string): boolean {
  const remoteParts = remote.split('.').map(Number);
  const localParts = local.split('.').map(Number);
  const length = Math.max(remoteParts.length, localParts.length);
  for (let i = 0; i < length; i += 1) {
    const remotePart = remoteParts[i] ?? 0;
    const localPart = localParts[i] ?? 0;
    if (remotePart > localPart) return true;
    if (remotePart < localPart) return false;
  }
  return false;
}

/**
 * Scans the GitHub Releases API payload (newest first) for the first
 * PocketPal debug APK asset that has a download URL. Any malformed shape
 * yields null so a broken API response stays a silent no-update.
 */
export function pickUpdateCandidate(
  releasesJson: unknown,
): UpdateCandidate | null {
  if (!Array.isArray(releasesJson)) return null;
  for (const release of releasesJson) {
    const assets = release?.assets;
    if (!Array.isArray(assets)) continue;
    for (const asset of assets) {
      const name = asset?.name;
      const url = asset?.browser_download_url;
      if (typeof name !== 'string' || typeof url !== 'string' || !url) {
        continue;
      }
      const version = parseReleaseVersion(name);
      if (!version) continue;
      const tagName = release?.tag_name;
      return {
        version,
        downloadUrl: url,
        tagName: typeof tagName === 'string' ? tagName : '',
      };
    }
  }
  return null;
}

/** Throttle gate: null/garbage timestamps always allow a check. */
export function shouldCheckForUpdate(
  lastCheckIso: string | null,
  nowMs: number,
  intervalMs = 86_400_000,
): boolean {
  if (!lastCheckIso) return true;
  const last = Date.parse(lastCheckIso);
  if (Number.isNaN(last)) return true;
  return nowMs - last >= intervalMs;
}
