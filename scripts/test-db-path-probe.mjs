#!/usr/bin/env node
/**
 * Database path probe: can the status page show where query time goes?
 *
 *   node scripts/test-db-path-probe.mjs
 *
 * Everything the probe touches is injected: a fake client whose execute()
 * answers against a scripted clock, a fake driver whose Client records the
 * dial, and sample gaps that run instantly. What is being pinned down:
 *
 *   1. pooled round trips come back as a median and a worst case
 *   2. pool counters are reported as they stand, ceiling included
 *   3. a fresh connection is timed apart from the pool, with the pool's TLS
 *      settings, and names the address family it dialled and the certificate
 *      it was handed
 *   4. a failing leg is reported instead of thrown, so the status page keeps
 *      answering with whatever the other legs learned
 *   5. only "postgres" mode dials; bridge and libsql never reach for a socket
 *   6. buildPoolConfig keeps sslmode=require as TLS with the name check off,
 *      honours PG_POOL_MAX, and leaves a plain local host unencrypted, because
 *      the probe's fresh dial goes through exactly that code
 */
import process from "node:process";
import { probeDbPath } from "../server/dbPathProbe.js";
import { buildPoolConfig } from "../server/postgresAdapter.js";

let failures = 0;
function check(name, condition, detail = "") {
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? `  -> ${detail}` : ""}`);
  }
}

function scriptedClock(values) {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)];
}

async function main() {
  console.log("db path probe: what the status page can see of the wire");

  // 15 clock reads: 1 start, 2 per pooled sample (5 samples), 3 for the fresh
  // dial (connect, connect done, query done), 1 for the closing probeMs.
  const clockValues = [0, 10, 17, 70, 71, 130, 131, 190, 191, 250, 251, 310, 355, 360, 1000];
  const instantSleep = async () => {};
  const healthyExecute = async () => ({ rows: [] });

  const seen = {};
  class FakeClient {
    constructor(config) {
      seen.config = config;
    }
    async connect() {
      this.connection = {
        stream: {
          remoteAddress: "2406:da1c::1",
          remoteFamily: "IPv6",
          getPeerCertificate: () => ({
            subject: { CN: "db.example.app" },
            issuer: { CN: "Example RDS CA" },
            valid_to: "Jan 1 00:00:00 2027 GMT",
          }),
        },
      };
    }
    async query() {
      return { rows: [] };
    }
    async end() {}
  }

  const db = {
    execute: healthyExecute,
    pool: { totalCount: 4, idleCount: 3, waitingCount: 0 },
  };
  const result = await probeDbPath(db, {
    url: "postgres://probe@db.example/app",
    mode: "postgres",
    poolMax: 20,
    loadPgFn: async () => ({ Client: FakeClient }),
    buildConfig: () => ({
      connectionString: "postgres://probe@db.example/app",
      ssl: { rejectUnauthorized: false },
    }),
    sleepFn: instantSleep,
    now: scriptedClock(clockValues),
  });

  check(
    "pooled round trips are summarised as median and worst",
    result.rttMs === 1 && result.rttMaxMs === 7,
    JSON.stringify({ rttMs: result.rttMs, rttMaxMs: result.rttMaxMs }),
  );
  check(
    "the pool reports its counters and the ceiling the probe was given",
    result.pool?.total === 4 &&
      result.pool?.idle === 3 &&
      result.pool?.waiting === 0 &&
      result.pool?.max === 20,
    JSON.stringify(result.pool),
  );
  check(
    "a fresh connection is timed apart from the pool",
    result.freshConnectMs === 45 && result.freshRttMs === 5,
    JSON.stringify({ freshConnectMs: result.freshConnectMs, freshRttMs: result.freshRttMs }),
  );
  check(
    "the fresh dial receives the pool's TLS settings",
    seen.config?.ssl?.rejectUnauthorized === false &&
      seen.config?.connectionString === "postgres://probe@db.example/app",
    JSON.stringify(seen.config),
  );
  check(
    "the socket names the address family it actually dialled",
    result.address?.family === "IPv6" && result.address?.address === "2406:da1c::1",
    JSON.stringify(result.address),
  );
  check(
    "the endpoint's certificate is named",
    result.peer?.subject === "db.example.app" &&
      result.peer?.issuer === "Example RDS CA" &&
      /2027/.test(result.peer?.validTo || ""),
    JSON.stringify(result.peer),
  );
  check(
    "the probe says how long it took in total",
    result.probeMs === 1000,
    String(result.probeMs),
  );

  console.log("\ndb path probe: a broken leg is reported, not thrown");

  const refused = await probeDbPath(
    {
      async execute() {
        throw new Error("connection refused");
      },
    },
    { sleepFn: instantSleep, now: scriptedClock(clockValues) },
  );
  check(
    "a pool that refuses queries still yields a report",
    refused.rttError === "connection refused" && refused.rttMs === undefined,
    JSON.stringify(refused),
  );

  class RefusingClient {
    async connect() {
      throw new Error("timeout expired");
    }
    async end() {}
  }
  const noDial = await probeDbPath(
    { execute: healthyExecute },
    {
      url: "postgres://probe@db.example/app",
      mode: "postgres",
      loadPgFn: async () => ({ Client: RefusingClient }),
      buildConfig: () => ({ connectionString: "postgres://probe@db.example/app", ssl: false }),
      sleepFn: instantSleep,
      now: scriptedClock(clockValues),
    },
  );
  check(
    "a refused fresh connection is reported as connectError",
    /timeout expired/.test(noDial.connectError || "") && noDial.rttMs === 1,
    JSON.stringify({ connectError: noDial.connectError, rttMs: noDial.rttMs }),
  );

  console.log("\ndb path probe: only postgres mode reaches for a socket");

  const libsql = await probeDbPath(
    { execute: healthyExecute },
    {
      url: "libsql://db.example",
      mode: "turso",
      sleepFn: instantSleep,
      now: scriptedClock(clockValues),
    },
  );
  check(
    "libsql mode measures the pool and stops there",
    libsql.rttMs === 1 && libsql.freshConnectMs === undefined && libsql.address === undefined,
    JSON.stringify(libsql),
  );

  const noPool = await probeDbPath(
    { execute: healthyExecute },
    { sleepFn: instantSleep, now: scriptedClock(clockValues) },
  );
  check(
    "a client without a pool reports no pool counters",
    !("pool" in noPool) && noPool.rttMs === 1,
    JSON.stringify(noPool),
  );

  console.log("\ndb path probe: the connection settings the fresh dial inherits");

  delete process.env.PG_POOL_MAX;
  const requireCfg = buildPoolConfig("postgres://user:pass@db.example:5432/app?sslmode=require");
  check(
    "sslmode=require reaches the pool as TLS with the name check off",
    requireCfg.ssl?.rejectUnauthorized === false && !requireCfg.connectionString.includes("sslmode="),
    JSON.stringify({ ssl: requireCfg.ssl, connectionString: requireCfg.connectionString }),
  );
  check("the pool defaults to twenty connections", requireCfg.max === 20, String(requireCfg.max));

  process.env.PG_POOL_MAX = "5";
  try {
    const cappedCfg = buildPoolConfig("postgres://user:pass@db.example:5432/app?sslmode=require");
    check("PG_POOL_MAX is honoured, because the probe reports that ceiling", cappedCfg.max === 5, String(cappedCfg.max));
  } finally {
    delete process.env.PG_POOL_MAX;
  }

  const localCfg = buildPoolConfig("postgres://user:pass@localhost:5432/app");
  check(
    "a plain local host stays unencrypted",
    localCfg.ssl === false,
    JSON.stringify(localCfg.ssl),
  );

  console.log(failures === 0 ? "\ndb path probe checks passed" : `\n${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
