#!/usr/bin/env node
/**
 * API proxy: the region pin that keeps queries off the ocean.
 *
 *   node scripts/test-api-proxy.mjs
 *
 * The Pages proxy is the only hop that runs before the function decides where
 * to execute, so it is where x-region gets set. fetch is stubbed to capture
 * the upstream request; what is being pinned down:
 *
 *   1. by default the upstream request asks for the database's region
 *   2. the pinned request still lands on the function's path (the string
 *      append this file's header comment exists for) and a GET carries no body
 *   3. a client-supplied x-region is replaced, not honoured
 *   4. JATEXT_FUNCTION_REGION overrides the pin
 *   5. `auto` (or an empty value) drops the pin entirely, which is the
 *      escape hatch during a region outage
 */
import process from "node:process";
import { onRequest } from "../functions/api/[[path]].js";

let failures = 0;
function check(name, condition, detail = "") {
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? `  -> ${detail}` : ""}`);
  }
}

const captured = [];
const realFetch = globalThis.fetch;

async function proxy(env, { path = "/api/auth-status", headers = {} } = {}) {
  const before = captured.length;
  const res = await onRequest({
    request: new Request(`https://jatextapp.pages.dev${path}`, { headers }),
    env,
  });
  return { res, upstream: captured[before] };
}

async function main() {
  globalThis.fetch = async (input) => {
    captured.push(input);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    console.log("api proxy: the request the backend actually receives");

    const automatic = await proxy({});
    check(
      "by default the upstream request is pinned to the database's region",
      automatic.upstream.headers.get("x-region") === "ap-southeast-2",
      String(automatic.upstream.headers.get("x-region")),
    );
    check(
      "the pinned request still lands on the function's path",
      automatic.upstream.url ===
        "https://nroosqwxyhkavdokxahn.supabase.co/functions/v1/jatext-api/api/auth-status",
      automatic.upstream.url,
    );
    check(
      "and a GET carries no body",
      automatic.upstream.body === null && automatic.res.status === 200,
      `body=${String(automatic.upstream.body)} status=${automatic.res.status}`,
    );

    const spoofed = await proxy({}, { headers: { "x-region": "us-east-1" } });
    check(
      "a client-supplied x-region is replaced, not honoured",
      spoofed.upstream.headers.get("x-region") === "ap-southeast-2",
      String(spoofed.upstream.headers.get("x-region")),
    );

    const overridden = await proxy({ JATEXT_FUNCTION_REGION: "ap-southeast-1" });
    check(
      "JATEXT_FUNCTION_REGION overrides the pin",
      overridden.upstream.headers.get("x-region") === "ap-southeast-1",
      String(overridden.upstream.headers.get("x-region")),
    );

    const automaticRegion = await proxy({ JATEXT_FUNCTION_REGION: "auto" });
    check(
      "`auto` falls back to automatic region selection",
      automaticRegion.upstream.headers.get("x-region") === null,
      String(automaticRegion.upstream.headers.get("x-region")),
    );

    const empty = await proxy({ JATEXT_FUNCTION_REGION: "" });
    check(
      "an empty value also drops the pin",
      empty.upstream.headers.get("x-region") === null,
      String(empty.upstream.headers.get("x-region")),
    );

    const query = await proxy({}, { path: "/api/health?probe=0" });
    check(
      "query strings travel with the path",
      query.upstream.url.endsWith("/api/health?probe=0"),
      query.upstream.url,
    );
  } finally {
    globalThis.fetch = realFetch;
  }

  console.log(failures === 0 ? "\napi proxy checks passed" : `\n${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
