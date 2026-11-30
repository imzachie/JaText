/**
 * Measures the path a query actually takes from this runtime to Postgres and
 * back, which is the half of latency that server-side statistics cannot see:
 * `pg_stat_statements` times the statement on the server, while every round trip
 * on the wire, including the TLS handshake of a connection that had to be
 * re-established, happens outside that window.
 *
 * One call reports, per field:
 *
 *   rttMs / rttMaxMs  a median and a worst case over a few `SELECT 1`s on the
 *                     pooled connection the app itself uses, i.e. the
 *                     steady-state cost of one query
 *   freshConnectMs    a brand-new connection: TCP, TLS, authentication. When
 *                     this is much larger than rttMs, pooled connections are
 *                     not surviving and every idle gap is paid for again
 *   pool              how many connections exist right now and whether any
 *                     query is waiting for one, which shows a pool too small
 *                     for the parallel wave the sync op fires
 *   address           the family and address the socket actually dialled
 *   peer              the endpoint's TLS certificate, the only place a
 *                     middlebox on the way to the database would show itself
 *
 * Failures are reported per leg instead of thrown: the status page has to keep
 * answering with whatever it did learn.
 */
import { loadPg, buildPoolConfig } from "./postgresAdapter.js";

const SAMPLE_COUNT = 5;
const SAMPLE_GAP_MS = 60;

function round2(value) {
  return Math.round(value * 100) / 100;
}

function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * @param db the client `getDb()` handed out (execute, and pool when it has one)
 * @param options.url        connection string, used only to dial a fresh client
 * @param options.mode       "postgres" dials, anything else (bridge, libsql) does not
 * @param options.poolMax    effective pool ceiling, reported next to the counters
 * @param options.loadPgFn   injectable for tests; defaults to the real driver loader
 * @param options.buildConfig injectable for tests; defaults to buildPoolConfig
 * @param options.sleepFn    injectable for tests so the sample gaps run instantly
 * @param options.now        injectable clock for tests
 */
export async function probeDbPath(db, options = {}) {
  const {
    url = "",
    mode = "",
    poolMax = null,
    loadPgFn = loadPg,
    buildConfig = buildPoolConfig,
    sleepFn = defaultSleep,
    now = () => performance.now(),
  } = options;

  const startedAt = now();
  const out = {};

  // Steady state: what one query costs on the connection the app already owns.
  const samples = [];
  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    if (i > 0) await sleepFn(SAMPLE_GAP_MS);
    try {
      const sampleStartedAt = now();
      await db.execute("SELECT 1 AS ok");
      samples.push(round2(now() - sampleStartedAt));
    } catch (err) {
      out.rttError = errorMessage(err);
      break;
    }
  }
  if (samples.length > 0) {
    const sorted = [...samples].sort((a, b) => a - b);
    out.rttMs = sorted[Math.floor(sorted.length / 2)];
    out.rttMaxMs = sorted[sorted.length - 1];
  }

  // Pool pressure, read while the samples above may still be in flight.
  const pool = db.pool;
  if (pool && typeof pool.totalCount === "number") {
    out.pool = {
      total: pool.totalCount,
      idle: pool.idleCount,
      waiting: pool.waitingCount,
      max: poolMax,
    };
  }

  // A fresh connection is what a cold pool slot costs, and the only place both
  // the dialled address and the endpoint's certificate are visible.
  if (url && mode === "postgres") {
    try {
      const poolConfig = buildConfig(url);
      const pg = await loadPgFn();
      const client = new pg.Client({
        connectionString: poolConfig.connectionString,
        ssl: poolConfig.ssl,
        connectionTimeoutMillis: 10_000,
      });
      try {
        const connectStartedAt = now();
        await client.connect();
        const connectedAt = now();
        await client.query("SELECT 1 AS ok");
        const queriedAt = now();
        out.freshConnectMs = round2(connectedAt - connectStartedAt);
        out.freshRttMs = round2(queriedAt - connectedAt);

        const stream = client.connection?.stream || client.connection;
        const certificate =
          typeof stream?.getPeerCertificate === "function" ? stream.getPeerCertificate() : null;
        if (certificate?.subject) {
          out.peer = {
            subject: certificate.subject.CN || null,
            issuer: certificate.issuer?.CN || null,
            validTo: certificate.valid_to || null,
          };
        }
        out.address = {
          address: stream?.remoteAddress || null,
          family: stream?.remoteFamily || null,
        };
      } finally {
        await client.end().catch(() => undefined);
      }
    } catch (err) {
      out.connectError = errorMessage(err);
    }
  }

  out.probeMs = round2(now() - startedAt);
  return out;
}
