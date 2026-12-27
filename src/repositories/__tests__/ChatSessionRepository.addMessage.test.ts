import {chatSessionRepository} from '../ChatSessionRepository';

const mockFindSession = jest.fn();
const mockCreate = jest.fn();
// Stateful rows: the messages query returns them sorted by position DESC,
// standing in for Q.sortBy('position', Q.desc) + Q.take(1).
const mockRows: any[] = [];

jest.mock('../../database', () => ({
  database: {
    write: (callback: () => Promise<void>) => callback(),
    collections: {
      get: (name: string) =>
        name === 'chat_sessions'
          ? {find: (id: string) => mockFindSession(id)}
          : {
              query: () => ({
                fetch: async () =>
                  [...mockRows].sort(
                    (a, b) => (b.position || 0) - (a.position || 0),
                  ),
              }),
              create: (build: (record: any) => void) => mockCreate(build),
            },
    },
  },
}));

jest.unmock('../ChatSessionRepository');

const message: any = {
  id: '',
  type: 'text',
  text: 'hello',
  author: {id: 'user'},
  createdAt: 1,
};

describe('ChatSessionRepository.addMessageToSession', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRows.length = 0;
    mockCreate.mockImplementation(async build => {
      const record: any = {id: `row-${mockRows.length + 1}`};
      build(record);
      mockRows.push(record);
      return record;
    });
  });

  it('writes the row into a session that exists', async () => {
    mockFindSession.mockResolvedValue({id: 'S'});

    const row = await chatSessionRepository.addMessageToSession('S', message);

    expect(mockFindSession).toHaveBeenCalledWith('S');
    expect(row).toMatchObject({id: 'row-1', sessionId: 'S', position: 1});
  });

  it('writes nothing once the session is gone', async () => {
    mockFindSession.mockRejectedValue(new Error('Record not found'));

    const row = await chatSessionRepository.addMessageToSession('S', message);

    expect(row).toBeUndefined();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('keeps a string author from legacy data instead of dropping it', async () => {
    mockFindSession.mockResolvedValue({id: 'S'});

    const row = await chatSessionRepository.addMessageToSession('S', {
      ...message,
      author: 'user-string',
    });

    expect((row as any).author).toBe('user-string');
  });

  it('does not mutate the caller metadata object', async () => {
    mockFindSession.mockResolvedValue({id: 'S'});
    const metadata = {custom: 'x'};

    await chatSessionRepository.addMessageToSession('S', {
      ...message,
      author: {id: 'user', firstName: 'Test'},
      metadata,
    });

    expect(metadata).toEqual({custom: 'x'});
  });

  it('appends after the highest position in a 100-message session', async () => {
    mockFindSession.mockResolvedValue({id: 'S'});
    for (let i = 1; i <= 100; i++) {
      mockRows.push({id: `old-${i}`, position: i});
    }

    const row = await chatSessionRepository.addMessageToSession('S', message);

    expect((row as any).position).toBe(101);
  });
});
