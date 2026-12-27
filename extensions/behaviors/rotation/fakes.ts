/**
 * In-memory fakes for mock mode (default) and tests: a Secrets Manager that
 * mimics staging-label semantics, and a Postgres that tracks role passwords.
 * State lives in a closure and is replaced (never mutated) on every change.
 */
import type { DbGateway, DbLogin, DbTarget } from "./db_gateway.ts";
import type { SecretRef, SecretStore, StageMap } from "./secret_store.ts";
import { serializeCredentials } from "./secret_store.ts";
import { generatePassword } from "./password.ts";
import { STAGE } from "./types.ts";

interface FakeVersion {
  readonly value: string;
  readonly stages: readonly string[];
}
type FakeSecrets = Readonly<
  Record<string, Readonly<Record<string, FakeVersion>>>
>;

export interface FakeSecretStore extends SecretStore {
  seed(secretId: string, secretString: string): string;
  has(secretId: string): boolean;
}

function withoutStage(
  versions: Readonly<Record<string, FakeVersion>>,
  stage: string,
) {
  return Object.fromEntries(
    Object.entries(versions).map((
      [id, v],
    ) => [id, { ...v, stages: v.stages.filter((s) => s !== stage) }]),
  );
}

function addStage(
  versions: Readonly<Record<string, FakeVersion>>,
  id: string,
  stage: string,
) {
  const v = versions[id];
  return { ...versions, [id]: { ...v, stages: [...v.stages, stage] } };
}

function findVersion(
  versions: Readonly<Record<string, FakeVersion>>,
  ref: SecretRef,
): string | undefined {
  if (ref.versionId) {
    const v = versions[ref.versionId];
    return v && (!ref.stage || v.stages.includes(ref.stage))
      ? ref.versionId
      : undefined;
  }
  const stage = ref.stage ?? STAGE.current;
  return Object.keys(versions).find((id) =>
    versions[id].stages.includes(stage)
  );
}

/** AWS semantics: moving AWSCURRENT labels the old current AWSPREVIOUS. */
function applyMove(
  versions: Readonly<Record<string, FakeVersion>>,
  stage: string,
  opts: { readonly moveTo?: string; readonly removeFrom?: string },
) {
  if (opts.moveTo && !versions[opts.moveTo]) {
    throw new Error(`ResourceNotFound: version ${opts.moveTo}`);
  }
  const holder = Object.keys(versions).find((id) =>
    versions[id].stages.includes(stage)
  );
  if (holder && holder !== opts.moveTo && holder !== opts.removeFrom) {
    throw new Error(
      `InvalidParameter: ${stage} is attached to ${holder}, not ${opts.removeFrom}`,
    );
  }
  const cleared = withoutStage(versions, stage);
  if (!opts.moveTo) return cleared;
  const moved = addStage(cleared, opts.moveTo, stage);
  const demoted = stage === STAGE.current && holder && holder !== opts.moveTo;
  return demoted
    ? addStage(withoutStage(moved, STAGE.previous), holder, STAGE.previous)
    : moved;
}

/** Runs fn, turning a synchronous throw into a rejected promise. */
function settle<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (err) {
    return Promise.reject(err);
  }
}

type Versions = Readonly<Record<string, FakeVersion>>;

/** Holds the immutable snapshot; every write swaps in a new object. */
function secretsCell() {
  let state: FakeSecrets = {};
  return {
    has: (secretId: string) => secretId in state,
    versionsOf(secretId: string): Versions {
      const v = state[secretId];
      if (!v) {
        throw new Error(
          `ResourceNotFoundException: secret ${secretId} not found`,
        );
      }
      return v;
    },
    replace(secretId: string, versions: Versions) {
      state = { ...state, [secretId]: versions };
    },
  };
}

function readValue(versions: Versions, secretId: string, ref: SecretRef) {
  const id = findVersion(versions, ref);
  if (!id) {
    throw new Error(`ResourceNotFoundException: no version for ${secretId}`);
  }
  return { versionId: id, secretString: versions[id].value };
}

function stageMapOf(versions: Versions): StageMap {
  return Object.fromEntries(
    Object.entries(versions).map(([id, v]) => [id, [...v.stages]]),
  );
}

export function createFakeSecretStore(): FakeSecretStore {
  const cell = secretsCell();
  return {
    has: cell.has,
    seed(secretId, secretString) {
      const id = crypto.randomUUID();
      cell.replace(secretId, {
        [id]: { value: secretString, stages: [STAGE.current] },
      });
      return id;
    },
    getValue: (secretId, ref) =>
      settle(() => readValue(cell.versionsOf(secretId), secretId, ref)),
    putPending: (secretId, secretString, token) =>
      settle(() => {
        const versions = withoutStage(cell.versionsOf(secretId), STAGE.pending);
        cell.replace(secretId, {
          ...versions,
          [token]: { value: secretString, stages: [STAGE.pending] },
        });
        return { versionId: token };
      }),
    listStages: (secretId) =>
      settle(() => stageMapOf(cell.versionsOf(secretId))),
    moveStage: (secretId, stage, opts) =>
      settle(() =>
        cell.replace(
          secretId,
          applyMove(cell.versionsOf(secretId), stage, opts),
        )
      ),
  };
}

export interface FakeDb extends DbGateway {
  passwordOf(username: string): string | undefined;
  seedUser(username: string, password: string): void;
}

export function createFakeDb(
  opts: { readonly failProbe?: boolean } = {},
): FakeDb {
  let users: Readonly<Record<string, string>> = {};
  const auth = (login: DbLogin) => users[login.username] === login.password;
  return {
    passwordOf: (u) => users[u],
    seedUser(u, p) {
      users = { ...users, [u]: p };
    },
    setPassword(
      _t: DbTarget,
      admin: DbLogin,
      username: string,
      newPassword: string,
    ) {
      if (!auth(admin)) {
        return Promise.reject(
          new Error(`password authentication failed for "${admin.username}"`),
        );
      }
      if (!(username in users)) {
        return Promise.reject(new Error(`role "${username}" does not exist`));
      }
      users = { ...users, [username]: newPassword };
      return Promise.resolve();
    },
    probe(_t: DbTarget, login: DbLogin) {
      if (opts.failProbe || !auth(login)) {
        return Promise.reject(
          new Error(
            `password authentication failed for user "${login.username}"`,
          ),
        );
      }
      return Promise.resolve();
    },
  };
}

export interface MockWorld {
  readonly store: FakeSecretStore;
  readonly db: FakeDb;
  /**
   * Creates the secret and the app role once. The admin role always takes the
   * caller's password: environments share this process but not an admin login.
   */
  seed(secretId: string, username: string, admin?: DbLogin): void;
}

const WORLD_KEY = Symbol.for("swamp-club-scenarios.rotation.mock-world");
type WorldHolder = { [WORLD_KEY]?: MockWorld };

function createMockWorld(): MockWorld {
  const store = createFakeSecretStore();
  const db = createFakeDb();
  return {
    store,
    db,
    seed(secretId, username, admin) {
      if (admin) db.seedUser(admin.username, admin.password);
      if (store.has(secretId)) return;
      const password = generatePassword(32);
      store.seed(secretId, serializeCredentials({ username, password }));
      db.seedUser(username, password);
    },
  };
}

/**
 * Process-wide mock world. Kept on globalThis so behaviors bundled
 * separately by swamp still share one fake Secrets Manager + DB per process.
 */
export function mockWorld(): MockWorld {
  const holder = globalThis as unknown as WorldHolder;
  holder[WORLD_KEY] ??= createMockWorld();
  return holder[WORLD_KEY];
}

export function resetMockWorld(): void {
  delete (globalThis as unknown as WorldHolder)[WORLD_KEY];
}
