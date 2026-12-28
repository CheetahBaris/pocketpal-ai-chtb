import {
  isNewerVersion,
  parseReleaseVersion,
  pickUpdateCandidate,
} from '../appUpdate';

describe('parseReleaseVersion', () => {
  test('parses version from debug apk asset name', () => {
    expect(parseReleaseVersion('PocketPal-1.26.0-debug.apk')).toBe('1.26.0');
  });

  test('rejects release variant asset', () => {
    expect(parseReleaseVersion('PocketPal-1.26.0-release.apk')).toBeNull();
  });

  test('rejects two-segment version', () => {
    expect(parseReleaseVersion('PocketPal-1.26-debug.apk')).toBeNull();
  });

  test('rejects unrelated asset', () => {
    expect(parseReleaseVersion('README.md')).toBeNull();
  });

  test('rejects suffix after the apk anchor', () => {
    expect(parseReleaseVersion('PocketPal-1.26.0-debug.apk.exe')).toBeNull();
  });
});

describe('isNewerVersion', () => {
  test('minor bump is newer', () => {
    expect(isNewerVersion('1.26.0', '1.25.2')).toBe(true);
  });

  test('patch bump is newer', () => {
    expect(isNewerVersion('1.25.3', '1.25.2')).toBe(true);
  });

  test('equal versions are not newer', () => {
    expect(isNewerVersion('1.25.2', '1.25.2')).toBe(false);
  });

  test('older version is not newer', () => {
    expect(isNewerVersion('1.25.1', '1.25.2')).toBe(false);
  });

  test('compares segments numerically, not lexically', () => {
    expect(isNewerVersion('1.25.10', '1.25.9')).toBe(true);
  });

  test('major bump wins over long patch tail', () => {
    expect(isNewerVersion('2.0.0', '1.99.99')).toBe(true);
  });
});

describe('pickUpdateCandidate', () => {
  test('null payload yields null', () => {
    expect(pickUpdateCandidate(null)).toBeNull();
  });

  test('object payload yields null', () => {
    expect(pickUpdateCandidate({})).toBeNull();
  });

  test('empty array yields null', () => {
    expect(pickUpdateCandidate([])).toBeNull();
  });

  test('string payload yields null', () => {
    expect(pickUpdateCandidate('str')).toBeNull();
  });

  test('picks the first matching asset with its download url', () => {
    const releases = [
      {
        tag_name: 'android-1.26.0-x-y',
        assets: [
          {
            name: 'PocketPal-1.26.0-debug.apk',
            browser_download_url: 'https://x/a.apk',
          },
        ],
      },
    ];
    expect(pickUpdateCandidate(releases)).toEqual({
      version: '1.26.0',
      downloadUrl: 'https://x/a.apk',
      tagName: 'android-1.26.0-x-y',
      changelog: '',
    });
  });

  test('captures the release body as the changelog, trimmed', () => {
    const releases = [
      {
        tag_name: 'android-1.26.0-x-y',
        body: '  - fix A\n- fix B  ',
        assets: [
          {
            name: 'PocketPal-1.26.0-debug.apk',
            browser_download_url: 'https://x/a.apk',
          },
        ],
      },
    ];
    expect(pickUpdateCandidate(releases)?.changelog).toBe('- fix A\n- fix B');
  });

  test('non-string body yields an empty changelog', () => {
    const releases = [
      {
        tag_name: 'android-1.26.0-x-y',
        body: {weird: true},
        assets: [
          {
            name: 'PocketPal-1.26.0-debug.apk',
            browser_download_url: 'https://x/a.apk',
          },
        ],
      },
    ];
    expect(pickUpdateCandidate(releases)?.changelog).toBe('');
  });

  test('skips a release without a matching asset and takes the next', () => {
    const releases = [
      {tag_name: 'android-1.26.0-x-y', assets: [{name: 'README.md'}]},
      {
        tag_name: 'android-1.25.3-x-y',
        assets: [
          {
            name: 'PocketPal-1.25.3-debug.apk',
            browser_download_url: 'https://x/b.apk',
          },
        ],
      },
    ];
    expect(pickUpdateCandidate(releases)).toEqual({
      version: '1.25.3',
      downloadUrl: 'https://x/b.apk',
      tagName: 'android-1.25.3-x-y',
      changelog: '',
    });
  });

  test('skips an asset without browser_download_url', () => {
    const releases = [
      {
        tag_name: 'android-1.26.0-x-y',
        assets: [{name: 'PocketPal-1.26.0-debug.apk'}],
      },
    ];
    expect(pickUpdateCandidate(releases)).toBeNull();
  });
});
