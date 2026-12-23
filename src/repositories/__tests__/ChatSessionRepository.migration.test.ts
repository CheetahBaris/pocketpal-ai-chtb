import {Q} from '@nozbe/watermelondb';

// jest/setup.ts globally replaces this module with
// __mocks__/repositories/ChatSessionRepository.js, so the unmock +
// requireActual below are load-bearing: without them every assertion here
// would pass against a stub that always reports failure.
jest.unmock('../ChatSessionRepository');

const {chatSessionRepository} = jest.requireActual('../ChatSessionRepository');

// Stateful fake database: records persist across calls within a test; write()
// rolls back when the callback throws, like WatermelonDB does.
jest.mock('../../database', () => {
  const stores: Record<string, any[]> = {
    chat_sessions: [],
    messages: [],
    completion_settings: [],
    global_settings: [],
  };
  let nextId = 1;

  const collection = (name: string) => ({
    create: async (preparer?: (record: any) => void) => {
      const record: any = {id: `rec-${nextId++}`};
      if (preparer) {
        preparer(record);
      }
      stores[name].push(record);
      return record;
    },
    query: (...clauses: any[]) => {
      const filters = clauses.filter(
        clause => clause && typeof clause.field === 'string',
      );
      const fetch = async () =>
        stores[name].filter(record =>
          filters.every(filter => record[filter.field] === filter.value),
        );
      return {fetch, where: () => collection(name).query(...filters)};
    },
    find: async (id: string) => stores[name].find(record => record.id === id),
  });

  const database = {
    collections: {get: (name: string) => collection(name)},
    write: async (callback: () => Promise<void>) => {
      const snapshot = Object.entries(stores).map(
        ([key, records]): [string, number] => [key, records.length],
      );
      try {
        await callback();
      } catch (error) {
        for (const [key, length] of snapshot) {
          stores[key].length = length;
        }
        throw error;
      }
    },
  };

  return {
    database,
    __stores: stores,
    __reset: () => {
      for (const key of Object.keys(stores)) {
        stores[key].length = 0;
      }
      nextId = 1;
    },
  };
});

jest.mock('@dr.pogodin/react-native-fs', () => {
  const files: Record<string, string> = {};
  const has = (path: string) =>
    Object.prototype.hasOwnProperty.call(files, path);
  return {
    DocumentDirectoryPath: '/docs',
    exists: jest.fn(async (path: string) => has(path)),
    readFile: jest.fn(async (path: string) => {
      if (!has(path)) {
        throw new Error(`ENOENT: no such file, ${path}`);
      }
      return files[path];
    }),
    writeFile: jest.fn(async (path: string, content: string) => {
      files[path] = content;
    }),
    unlink: jest.fn(async (path: string) => {
      delete files[path];
    }),
    __files: files,
    __reset: () => {
      for (const path of Object.keys(files)) {
        delete files[path];
      }
    },
  };
});

// The global watermelondb mock drops Q.where arguments; keep them so the fake
// database can filter for real.
(Q.where as jest.Mock).mockImplementation((field: string, value: unknown) => ({
  field,
  value,
}));

const databaseMock = jest.requireMock('../../database') as any;
const rnfsMock = jest.requireMock('@dr.pogodin/react-native-fs') as any;

const MIGRATION_FLAG = '/docs/db-migration-complete.flag';
const LEGACY_DATA = '/docs/session-metadata.json';

const legacySession = (title: string, messageCount = 2) => ({
  title,
  date: '2024-01-01T00:00:00Z',
  completionSettings: {temperature: 0.7},
  messages: Array.from({length: messageCount}, (_, index) => ({
    author: index % 2 === 0 ? 'user-1' : {id: 'pal-1', firstName: 'Pal'},
    type: 'text',
    text: `${title} message ${index}`,
    metadata: {},
    createdAt: 1700000000000 + index,
  })),
});

const seedLegacySessions = (sessions: unknown[]) => {
  rnfsMock.__files[LEGACY_DATA] = JSON.stringify(sessions);
};

const flagRows = () =>
  databaseMock.__stores.global_settings.filter(
    (record: any) => record.key === 'jsonMigrationDone',
  );

describe('ChatSessionRepository JSON migration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseMock.__reset();
    rnfsMock.__reset();
  });

  it('writes the completion flag inside the same transaction as the data', async () => {
    seedLegacySessions([legacySession('Alpha')]);

    await expect(chatSessionRepository.checkAndMigrateFromJSON()).resolves.toBe(
      true,
    );

    expect(databaseMock.__stores.chat_sessions).toHaveLength(1);
    expect(databaseMock.__stores.messages).toHaveLength(2);
    expect(flagRows()).toHaveLength(1);
    // The flag must not be a separate RNFS file write anymore
    expect(rnfsMock.writeFile).not.toHaveBeenCalled();
  });

  it('does not duplicate history when the app crashes between commit and flag write', async () => {
    seedLegacySessions([legacySession('Alpha')]);
    // Old flag mechanism wrote the RNFS file after the commit - simulate the
    // crash there. The new mechanism never touches RNFS, so this never fires.
    rnfsMock.writeFile.mockRejectedValueOnce(new Error('crash'));

    await chatSessionRepository.checkAndMigrateFromJSON();
    await chatSessionRepository.checkAndMigrateFromJSON();

    expect(databaseMock.__stores.chat_sessions).toHaveLength(1);
    expect(flagRows()).toHaveLength(1);
  });

  it('skips a malformed session, migrates the rest, and writes the flag', async () => {
    seedLegacySessions([
      legacySession('Alpha'),
      {title: 'Broken', date: '2024-01-02T00:00:00Z'}, // no messages array
      legacySession('Beta', 1),
    ]);

    await expect(chatSessionRepository.checkAndMigrateFromJSON()).resolves.toBe(
      true,
    );

    expect(databaseMock.__stores.chat_sessions).toHaveLength(2);
    expect(databaseMock.__stores.messages).toHaveLength(3);
    expect(flagRows()).toHaveLength(1);
  });

  it('returns false and writes no flag when the legacy file is corrupt', async () => {
    rnfsMock.__files[LEGACY_DATA] = '{not-json';

    await expect(chatSessionRepository.checkAndMigrateFromJSON()).resolves.toBe(
      false,
    );

    expect(flagRows()).toHaveLength(0);
    expect(databaseMock.__stores.chat_sessions).toHaveLength(0);
  });

  it('adopts the legacy RNFS flag without re-migrating', async () => {
    rnfsMock.__files[MIGRATION_FLAG] = 'true';
    seedLegacySessions([legacySession('Alpha')]);

    await expect(chatSessionRepository.checkAndMigrateFromJSON()).resolves.toBe(
      true,
    );

    expect(databaseMock.__stores.chat_sessions).toHaveLength(0);
    expect(flagRows()).toHaveLength(1);
    expect(rnfsMock.unlink).toHaveBeenCalledWith(MIGRATION_FLAG);
  });

  it('marks done and returns true when there is no legacy data', async () => {
    await expect(chatSessionRepository.checkAndMigrateFromJSON()).resolves.toBe(
      true,
    );

    expect(flagRows()).toHaveLength(1);
    expect(rnfsMock.writeFile).not.toHaveBeenCalled();
  });
});
