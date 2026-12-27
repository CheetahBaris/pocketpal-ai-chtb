jest.unmock('../../store');

import {runInAction} from 'mobx';

import {modelStore} from '..';
import {
  basicModel,
  downloadedModel,
  remoteModel,
  testServer,
} from '../../../jest/fixtures/models';

jest.mock('../../utils/deviceCapabilities', () => ({
  ...jest.requireActual('../../utils/deviceCapabilities'),
  checkGpuSupport: jest.fn().mockResolvedValue({isSupported: false}),
  isHighEndDevice: jest.fn().mockResolvedValue(false),
}));

jest.mock('../../services/downloads', () => ({
  DownloadCancelledError: class extends Error {},
  downloadManager: {
    isDownloading: jest.fn().mockReturnValue(false),
    startDownload: jest.fn(),
    cancelDownload: jest.fn(),
    setCallbacks: jest.fn(),
    syncWithActiveDownloads: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../../services/deviceRules/rules', () => ({
  fetchRules: jest.fn().mockResolvedValue(null),
}));

jest.mock('../ServerStore', () => ({
  serverStore: {
    getApiKey: jest.fn().mockResolvedValue(undefined),
    servers: [] as any[],
    fetchRemoteModelCaps: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../RouterStore', () => ({
  routerStore: {
    ensureLoaded: jest.fn().mockResolvedValue(undefined),
    ensureReady: jest.fn().mockResolvedValue(undefined),
    cancel: jest.fn(),
  },
}));

// The 100ms native-cleanup delay inside a queued load op needs real time, so
// poll with setTimeout instead of setImmediate spins.
const waitUntil = async (condition: () => boolean) => {
  for (let i = 0; i < 500 && !condition(); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  expect(condition()).toBe(true);
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return {promise, resolve};
}

const fakeCtx = (id: number) => ({
  id,
  release: jest.fn().mockResolvedValue(undefined),
  releaseMultimodal: jest.fn().mockResolvedValue(undefined),
  stopCompletion: jest.fn().mockResolvedValue(undefined),
  completion: jest.fn(),
  isMultimodalEnabled: jest.fn().mockResolvedValue(false),
});

describe('ModelStore context races', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    runInAction(() => {
      modelStore.models = [];
      modelStore.activeModelId = undefined;
      modelStore.context = undefined;
      modelStore.engine = undefined;
      modelStore.isMultimodalActive = false;
      modelStore.inferencing = false;
      modelStore.isStreaming = false;
    });
    (modelStore as any).pendingModelId = null;
    const {serverStore} = require('../ServerStore');
    serverStore.servers = [];
  });

  afterEach(async () => {
    modelStore.abortActiveGeneration();
    await modelStore.releaseContext(true);
  });

  it('honours a model tapped while another is still loading', async () => {
    const {initLlama} = require('llama.rn');
    const gate = deferred<void>();
    const ctxA = fakeCtx(1);
    const ctxB = fakeCtx(2);
    (initLlama as jest.Mock).mockReset();
    (initLlama as jest.Mock)
      .mockImplementationOnce(() => gate.promise.then(() => ctxA))
      .mockImplementation(async () => ctxB);

    const loadA = modelStore.initContext(basicModel);
    await waitUntil(() => (initLlama as jest.Mock).mock.calls.length === 1);

    // Tap B while A still loads: B must not be dropped when A completes.
    const loadB = modelStore.initContext(downloadedModel);
    gate.resolve();

    await Promise.all([loadA, loadB]);

    expect(modelStore.activeModelId).toBe(downloadedModel.id);
    expect(initLlama).toHaveBeenCalledTimes(2);
    // context is observable-deep, so the stored ctxB is a proxy: compare by id.
    expect((modelStore.context as any)?.id).toBe(ctxB.id);
  });

  it('keeps context and engine consistent when a local load is queued during a remote switch', async () => {
    const {initLlama} = require('llama.rn');
    const {serverStore} = require('../ServerStore');
    serverStore.servers = [testServer];

    const gate = deferred<void>();
    const ctxA = fakeCtx(1);
    const ctxB = fakeCtx(2);
    (initLlama as jest.Mock).mockReset();
    (initLlama as jest.Mock)
      .mockImplementationOnce(() => gate.promise.then(() => ctxA))
      .mockImplementation(async () => ctxB);

    // 1. Local load L starts and suspends inside initLlama.
    const loadL = modelStore.initContext(basicModel);
    await waitUntil(() => (initLlama as jest.Mock).mock.calls.length === 1);

    // 2. Remote switch R queues behind L.
    const switching = modelStore.setRemoteModel(remoteModel);
    // 3. Local load L2 queues behind R — the last tap must win.
    const loadL2 = modelStore.initContext(downloadedModel);

    gate.resolve();
    await Promise.all([loadL, switching, loadL2]);

    expect(modelStore.activeModelId).toBe(downloadedModel.id);
    expect((modelStore.context as any)?.id).toBe(ctxB.id);
    expect(modelStore.activeRemoteBinding).toBeUndefined();
  });
});
