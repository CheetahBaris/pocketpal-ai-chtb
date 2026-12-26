import {Platform} from 'react-native';
import {runInAction} from 'mobx';
import type {LlamaContext} from 'llama.rn';

jest.mock('../../specs/NativeLocalServer', () => ({
  __esModule: true,
  default: {
    addListener: jest.fn(),
    removeListeners: jest.fn(),
    start: jest.fn(),
    stop: jest.fn(),
    getStatus: jest.fn().mockResolvedValue({
      running: false,
      port: 8080,
      allowLan: false,
      bytesIn: 0,
      bytesOut: 0,
      cpuPercent: 0,
      processMemoryBytes: 0,
      systemMemoryUsedBytes: 0,
      systemMemoryTotalBytes: 0,
      batteryTempC: 0,
      batteryLevel: 0,
    }),
    updateNotification: jest.fn(),
    respond: jest.fn(),
    streamStart: jest.fn(),
    streamChunk: jest.fn(),
    streamEnd: jest.fn(),
  },
}));

jest.mock('../ModelStore', () => ({
  modelStore: require('../../../__mocks__/stores/modelStore').mockModelStore,
}));

const originalOS = Platform.OS;
Platform.OS = 'android';

const {localServerStore: store} =
  require('../LocalServerStore') as typeof import('../LocalServerStore');
const NativeLocalServer = require('../../specs/NativeLocalServer').default as {
  respond: jest.Mock;
};
const {mockModelStore} = require('../../../__mocks__/stores/modelStore');

type FakeEngine = {
  completion: jest.Mock;
  stopCompletion: jest.Mock;
};

const CHAT_BODY = JSON.stringify({
  messages: [{role: 'user', content: 'hi'}],
  max_tokens: 32,
});

const fire = (requestId: string, overrides: Record<string, unknown> = {}) => {
  (store as any).onRequest({
    requestId,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: '{}',
    body: CHAT_BODY,
    remoteAddress: '127.0.0.1',
    ...overrides,
  });
};

const waitQueue = () => (store as any).queue as Promise<void>;

const respondCall = (requestId: string) =>
  NativeLocalServer.respond.mock.calls.find(call => call[0] === requestId);

let fakeEngine: FakeEngine;

beforeEach(() => {
  mockModelStore.resetGenerationSlot();
  fakeEngine = {
    completion: jest.fn(async () => ({
      text: 'Hello',
      content: 'Hello',
      tokens_evaluated: 3,
      tokens_predicted: 2,
    })),
    stopCompletion: jest.fn(async () => {}),
  };
  mockModelStore.engine = fakeEngine as any;
  mockModelStore.context = fakeEngine as unknown as LlamaContext;
  mockModelStore.activeModelId = 'model-2';
  runInAction(() => {
    store.running = true;
    store.modelId = 'model-2';
  });
});

afterAll(() => {
  Platform.OS = originalOS;
});

describe('LocalServerStore generation lease', () => {
  it('waits for a chat generation that already holds the lease', async () => {
    const held = await mockModelStore.acquireGeneration();
    expect(held).not.toBeNull();

    fire('r1');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fakeEngine.completion).not.toHaveBeenCalled();

    held!.end();
    await waitQueue();
    expect(fakeEngine.completion).toHaveBeenCalledTimes(1);
    expect(respondCall('r1')?.[1]).toBe(200);
  });

  it('holds the lease for the whole completion and releases it afterwards', async () => {
    let releaseCompletion: (result: unknown) => void = () => {};
    fakeEngine.completion.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseCompletion = resolve;
        }),
    );

    fire('r2');
    await new Promise(resolve => setTimeout(resolve, 0));
    try {
      expect(mockModelStore.tryAcquireGeneration()).toBeNull();
    } finally {
      // A failed assertion must not leave the request pending on the shared
      // queue, or every later test would time out behind it.
      releaseCompletion({
        text: 'Hello',
        content: 'Hello',
        tokens_evaluated: 3,
        tokens_predicted: 2,
      });
      await waitQueue();
    }
    const lease = mockModelStore.tryAcquireGeneration();
    expect(lease).not.toBeNull();
    lease?.end();
  });

  it('releases the lease when the completion fails', async () => {
    fakeEngine.completion.mockRejectedValueOnce(new Error('boom'));

    fire('r3');
    await waitQueue();

    const lease = mockModelStore.tryAcquireGeneration();
    expect(lease).not.toBeNull();
    lease?.end();
    expect(respondCall('r3')?.[1]).toBe(500);
  });

  it('answers 503 when no engine can be granted', async () => {
    mockModelStore.engine = undefined;

    fire('r4');
    await waitQueue();

    const call = respondCall('r4');
    expect(call?.[1]).toBe(503);
    expect(JSON.parse(call?.[3] ?? '{}').error.message).toMatch(/busy/i);
  });

  it('rejects a cross-origin request without CORS headers', async () => {
    fire('r5', {headers: JSON.stringify({origin: 'https://evil.example'})});
    await waitQueue();

    const call = respondCall('r5');
    expect(call?.[1]).toBe(403);
    expect(
      JSON.parse(call?.[2] ?? '{}')['Access-Control-Allow-Origin'],
    ).toBeUndefined();
    expect(fakeEngine.completion).not.toHaveBeenCalled();
  });

  it('serves a loopback page with CORS headers', async () => {
    fire('r6', {headers: JSON.stringify({origin: 'http://localhost:3000'})});
    await waitQueue();

    const call = respondCall('r6');
    expect(call?.[1]).toBe(200);
    expect(JSON.parse(call?.[2] ?? '{}')['Access-Control-Allow-Origin']).toBe(
      '*',
    );
  });

  it('drops a request whose client disconnected while it waited for the lease', async () => {
    const held = await mockModelStore.acquireGeneration();
    fire('r7');
    await new Promise(resolve => setTimeout(resolve, 0));
    try {
      expect(fakeEngine.completion).not.toHaveBeenCalled();
      (store as any).onClientClosed('r7');
    } finally {
      held!.end();
      await waitQueue();
    }

    expect(fakeEngine.completion).not.toHaveBeenCalled();
    expect(respondCall('r7')?.[1]).toBe(503);
  });

  it('answers 503 instead of swapping the model while a generation runs', async () => {
    mockModelStore.initContext.mockClear();
    const held = await mockModelStore.acquireGeneration();
    mockModelStore.activeModelId = 'model-1';
    try {
      fire('r8');
      await waitQueue();

      expect(respondCall('r8')?.[1]).toBe(503);
      // initContext would release the context and abort the chat generation.
      expect(mockModelStore.initContext).not.toHaveBeenCalled();
      expect(fakeEngine.completion).not.toHaveBeenCalled();
    } finally {
      held!.end();
      mockModelStore.activeModelId = 'model-2';
    }
  });

  it('drops a request when the server stops while it waited for the lease', async () => {
    const held = await mockModelStore.acquireGeneration();
    fire('r9');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fakeEngine.completion).not.toHaveBeenCalled();

    runInAction(() => {
      store.running = false;
    });
    held!.end();
    await waitQueue();

    expect(fakeEngine.completion).not.toHaveBeenCalled();
    expect(respondCall('r9')?.[1]).toBe(503);
  });
});
