/**
 * Streaming-session API of the TinyASR engine: the native JSON event stream
 * (commit / replace / partial / eou) folded into cumulative text, and the
 * session lifecycle. The native spec is faked here — in jest it resolves to
 * null (Platform.OS is ios), so the real module cannot be used.
 */
jest.mock('../../../../../specs/NativeTinyAsr', () => ({
  __esModule: true,
  default: {
    isAvailable: jest.fn(async () => true),
    gunzip: jest.fn(async () => {}),
    load: jest.fn(async () => {}),
    transcribe: jest.fn(async () => ''),
    cancel: jest.fn(async () => {}),
    release: jest.fn(async () => {}),
    sessionNew: jest.fn(async () => {}),
    sessionPush: jest.fn(async () => '[]'),
    sessionFinish: jest.fn(async () => '[]'),
    sessionFree: jest.fn(async () => {}),
    sessionSetContext: jest.fn(async () => {}),
  },
}));

const {tinyAsrEngine} = require('../index') as typeof import('../index');
const nativeMock = require('../../../../../specs/NativeTinyAsr').default as {
  load: jest.Mock;
  sessionNew: jest.Mock;
  sessionPush: jest.Mock;
  sessionFinish: jest.Mock;
  sessionFree: jest.Mock;
  sessionSetContext: jest.Mock;
};

const PCM = new Uint8Array([0, 0, 1, 0]);
const events = (raw: unknown[]): string => JSON.stringify(raw);

describe('tinyAsrEngine sessions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    nativeMock.sessionPush.mockResolvedValue('[]');
    nativeMock.sessionFinish.mockResolvedValue('[]');
  });

  // The engine is a module singleton; each test starts from no session.
  afterEach(async () => {
    await tinyAsrEngine.release();
  });

  it('opens a session with the given language', async () => {
    await tinyAsrEngine.beginSession('ru');
    expect(nativeMock.sessionNew).toHaveBeenCalledWith('ru');
  });

  it('defaults the session language to empty (native falls back to ru)', async () => {
    await tinyAsrEngine.beginSession();
    expect(nativeMock.sessionNew).toHaveBeenCalledWith('');
  });

  it('refuses to feed or end before a session starts', async () => {
    await expect(tinyAsrEngine.feedSession(PCM)).rejects.toThrow(
      /not started/i,
    );
    await expect(tinyAsrEngine.endSession()).rejects.toThrow(/not started/i);
  });

  it('folds commit, partial, replace and eou events into cumulative text', async () => {
    await tinyAsrEngine.beginSession('ru');

    nativeMock.sessionPush.mockResolvedValueOnce(
      events([{type: 'commit', words: [{text: 'привет'}, {text: 'мир'}]}]),
    );
    expect(await tinyAsrEngine.feedSession(PCM)).toEqual({
      committed: 'привет мир',
      partial: '',
      eou: false,
    });

    nativeMock.sessionPush.mockResolvedValueOnce(
      events([
        {type: 'partial', open: [{text: 'как'}], tail: [{text: 'дела'}]},
      ]),
    );
    expect(await tinyAsrEngine.feedSession(PCM)).toEqual({
      committed: 'привет мир',
      partial: 'как дела',
      eou: false,
    });

    // A paragraph-formatting re-decode replaces committed wholesale, and a
    // strong end-of-turn signal flips the flag.
    nativeMock.sessionPush.mockResolvedValueOnce(
      events([
        {type: 'replace', words: [{text: 'Привет, мир!'}]},
        {type: 'eou', at: 1.2, p: 0.9},
      ]),
    );
    expect(await tinyAsrEngine.feedSession(PCM)).toEqual({
      committed: 'Привет, мир!',
      partial: 'как дела',
      eou: true,
    });
  });

  it('ignores a weak end-of-turn signal', async () => {
    await tinyAsrEngine.beginSession('ru');
    nativeMock.sessionPush.mockResolvedValueOnce(
      events([{type: 'eou', at: 0.3, p: 0.2}]),
    );
    expect((await tinyAsrEngine.feedSession(PCM)).eou).toBe(false);
  });

  it('endSession returns the final text and closes the session', async () => {
    await tinyAsrEngine.beginSession('ru');
    nativeMock.sessionFinish.mockResolvedValueOnce(
      events([{type: 'commit', words: [{text: 'пока'}]}]),
    );
    expect(await tinyAsrEngine.endSession()).toEqual({
      committed: 'пока',
      partial: '',
      eou: false,
    });
    await expect(tinyAsrEngine.endSession()).rejects.toThrow(/not started/i);
  });

  it('cancelSession frees the native session and is safe without one', async () => {
    await tinyAsrEngine.cancelSession();
    expect(nativeMock.sessionFree).toHaveBeenCalledTimes(1);

    await tinyAsrEngine.beginSession('ru');
    await tinyAsrEngine.cancelSession();
    expect(nativeMock.sessionFree).toHaveBeenCalledTimes(2);
    await expect(tinyAsrEngine.feedSession(PCM)).rejects.toThrow(
      /not started/i,
    );
  });

  it('setSessionContext biases toward the title only inside a session', async () => {
    await tinyAsrEngine.setSessionContext('Мой чат');
    expect(nativeMock.sessionSetContext).not.toHaveBeenCalled();

    await tinyAsrEngine.beginSession('ru');
    await tinyAsrEngine.setSessionContext('Мой чат');
    expect(nativeMock.sessionSetContext).toHaveBeenCalledWith(
      'Мой чат',
      '',
      '',
      0,
    );
  });

  it('release closes any open session', async () => {
    await tinyAsrEngine.beginSession('ru');
    await tinyAsrEngine.release();
    await expect(tinyAsrEngine.feedSession(PCM)).rejects.toThrow(
      /not started/i,
    );
  });
});
