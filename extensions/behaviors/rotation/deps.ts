/**
 * Dependency resolution shared by the rotation behaviors.
 * Order: injected (tests) -> mock world (SWAMP_MOCK != "false") -> real AWS/RDS.
 */
import { isMockMode } from "../_shared/mock.ts";
import type { FetchFn } from "../_shared/slack.ts";
import {
  type DbGateway,
  type DbLogin,
  type DbTarget,
  loadPostgresGateway,
} from "./db_gateway.ts";
import { mockWorld } from "./fakes.ts";
import { realSleep, type Sleep } from "./retry.ts";
import { loadAwsSecretStore, type SecretStore } from "./secret_store.ts";
import type { AdminDbGlobals, DbGlobals, SecretGlobals } from "./types.ts";

/** Test-only injection point; never set by workflows (not in any arg schema). */
export interface InjectedDeps {
  readonly store?: SecretStore;
  readonly db?: DbGateway;
  readonly sleep?: Sleep;
  readonly now?: () => number;
  readonly fetchFn?: FetchFn;
  readonly mock?: boolean;
}

export function mockEnabled(deps?: InjectedDeps): boolean {
  return deps?.mock ?? isMockMode();
}

export function adminLogin(g: AdminDbGlobals): DbLogin {
  return { username: g.adminUser, password: g.adminPassword };
}

export function resolveStore(
  g: SecretGlobals,
  deps?: InjectedDeps,
  admin?: DbLogin,
): SecretStore {
  if (deps?.store) return deps.store;
  if (mockEnabled(deps)) {
    const world = mockWorld();
    world.seed(g.secretId, g.dbUser, admin);
    return world.store;
  }
  return loadAwsSecretStore(g.region);
}

export function resolveDb(deps?: InjectedDeps): DbGateway {
  if (deps?.db) return deps.db;
  if (mockEnabled(deps)) return mockWorld().db;
  return loadPostgresGateway();
}

export function dbTarget(g: DbGlobals): DbTarget {
  return {
    host: g.dbHost,
    port: g.dbPort,
    database: g.dbName,
    sslMode: g.sslMode,
    sslRootCertPath: g.sslRootCertPath,
  };
}

export function sleepOf(deps?: InjectedDeps): Sleep {
  return deps?.sleep ?? realSleep;
}

export function nowOf(deps?: InjectedDeps): () => number {
  return deps?.now ?? (() => performance.now());
}
