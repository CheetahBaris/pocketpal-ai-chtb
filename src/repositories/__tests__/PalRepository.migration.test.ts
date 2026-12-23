import {palRepository} from '../PalRepository';
import {Q} from '@nozbe/watermelondb';

// Stateful fake database: records persist across calls within a test.
jest.mock('../../database', () => {
  const stores: Record<string, any[]> = {
    local_pals: [],
    global_settings: [],
  };
  let nextId = 1;

  const collection = (name: string) => ({
    create: async (preparer?: (record: any) => void) => {
      const record: any = {
        id: `rec-${nextId++}`,
        destroyPermanently: async () => {
          const index = stores[name].indexOf(record);
          if (index >= 0) {
            stores[name].splice(index, 1);
          }
        },
      };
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

  return {
    database: {
      collections: {get: (name: string) => collection(name)},
      write: async (callback: () => Promise<void>) => {
        await callback();
      },
    },
    __stores: stores,
    __reset: () => {
      for (const key of Object.keys(stores)) {
        stores[key].length = 0;
      }
      nextId = 1;
    },
  };
});

jest.mock('@react-native-async-storage/async-storage', () => {
  const values = new Map<string, string>();
  return {
    __esModule: true,
    default: {
      getItem: jest.fn(async (key: string) => values.get(key) ?? null),
      setItem: jest.fn(async (key: string, value: string) => {
        values.set(key, value);
      }),
      removeItem: jest.fn(async (key: string) => {
        values.delete(key);
      }),
      clear: jest.fn(async () => values.clear()),
    },
    __values: values,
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
const storageMock = jest.requireMock(
  '@react-native-async-storage/async-storage',
) as any;

const MIGRATION_FLAG = '/docs/pal-db-migration-complete.flag';

const legacyPal = (id: string, name: string) => ({
  id,
  name,
  palType: 'assistant',
  systemPrompt: `You are ${name}.`,
  originalSystemPrompt: `You are ${name}.`,
  isSystemPromptChanged: false,
  useAIPrompt: false,
});

const seedLegacyPals = (count: number) => {
  storageMock.__values.set(
    'PalStore',
    JSON.stringify({
      pals: Array.from({length: count}, (_, index) =>
        legacyPal(`pal-${index + 1}`, `Pal ${index + 1}`),
      ),
    }),
  );
};

const flagRows = () =>
  databaseMock.__stores.global_settings.filter(
    (record: any) => record.key === 'palMigrationDone',
  );

describe('PalRepository JSON migration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseMock.__reset();
    rnfsMock.__reset();
    storageMock.__values.clear();
  });

  it('writes the completion flag inside the same transaction as the pals', async () => {
    seedLegacyPals(2);

    await expect(palRepository.checkAndMigrateFromJSON()).resolves.toBe(true);

    expect(databaseMock.__stores.local_pals).toHaveLength(2);
    expect(flagRows()).toHaveLength(1);
    // The flag must not be a separate RNFS file write anymore
    expect(rnfsMock.writeFile).not.toHaveBeenCalled();
    // Old data is removed only after the flag is committed
    expect(storageMock.__values.has('PalStore')).toBe(false);
  });

  it('does not duplicate pals when the app crashes between commit and flag write', async () => {
    seedLegacyPals(1);
    // Old mechanism wrote the RNFS flag after the commit - simulate the
    // crash there. The new mechanism never touches RNFS, so this never fires.
    rnfsMock.writeFile.mockRejectedValueOnce(new Error('crash'));

    await palRepository.checkAndMigrateFromJSON();
    await palRepository.checkAndMigrateFromJSON();

    expect(databaseMock.__stores.local_pals).toHaveLength(1);
    expect(flagRows()).toHaveLength(1);
  });

  it('returns true and writes the flag when there is no legacy data', async () => {
    await expect(palRepository.checkAndMigrateFromJSON()).resolves.toBe(true);

    expect(flagRows()).toHaveLength(1);
    expect(databaseMock.__stores.local_pals).toHaveLength(0);
  });

  it('returns false and writes no flag when the stored JSON is corrupt', async () => {
    storageMock.__values.set('PalStore', '{not-json');

    await expect(palRepository.checkAndMigrateFromJSON()).resolves.toBe(false);

    expect(flagRows()).toHaveLength(0);
    expect(databaseMock.__stores.local_pals).toHaveLength(0);
  });

  it('adopts the legacy RNFS flag without re-migrating', async () => {
    rnfsMock.__files[MIGRATION_FLAG] = 'true';
    seedLegacyPals(2);

    await expect(palRepository.checkAndMigrateFromJSON()).resolves.toBe(true);

    expect(databaseMock.__stores.local_pals).toHaveLength(0);
    expect(flagRows()).toHaveLength(1);
    expect(rnfsMock.unlink).toHaveBeenCalledWith(MIGRATION_FLAG);
  });

  it('resetMigration clears the pals and the database flag', async () => {
    seedLegacyPals(2);
    await palRepository.checkAndMigrateFromJSON();
    expect(flagRows()).toHaveLength(1);

    await palRepository.resetMigration();

    expect(databaseMock.__stores.local_pals).toHaveLength(0);
    expect(flagRows()).toHaveLength(0);
  });
});
