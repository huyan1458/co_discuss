import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import entry from "../backend/entry_worker.mjs";
import worker from "../backend/worker.mjs";

const HOST = "a".repeat(32);
const OTHER = "b".repeat(32);
const TOKEN = "c".repeat(64);

function fixture(context) {
  const sql = new DatabaseSync(":memory:");
  context.after(() => sql.close());
  sql.exec(readFileSync(new URL("../backend/schema.sql", import.meta.url), "utf8"));
  sql.exec("DROP TABLE admin_setup; CREATE TABLE admin_setup(token_hash TEXT PRIMARY KEY,created_at INTEGER NOT NULL)");
  function prepare(query, values = []) {
    const statement = sql.prepare(query);
    return {
      bind: (...args) => prepare(query, args),
      first: column => {
        const row = statement.get(...values);
        return column ? row?.[column] : row;
      },
      run: () => ({ meta: statement.run(...values) }),
    };
  }
  function batch(statements) {
    sql.exec("BEGIN");
    try {
      const results = statements.map(statement => statement.run());
      sql.exec("COMMIT");
      return results;
    } catch (error) {
      sql.exec("ROLLBACK");
      throw error;
    }
  }
  const calls = [];
  const env = { SHARED_RELAY: "1", DB: { prepare, batch }, RELAY: {
    idFromName: name => name.split(":")[0],
    get: machine => ({ fetch: () => {
      calls.push(machine);
      return Response.json({ online: true });
    } }),
  } };
  const issue = code => sql.prepare("INSERT INTO admin_setup VALUES (?,unixepoch())").run(createHash("sha256").update(code).digest("hex"));
  return { env, sql, issue, calls };
}

function call(env, path, body, token) {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (token) headers.set("X-Machine-Token", token);
  return worker.fetch(new Request("https://relay.test" + path, {
    headers, method: body ? "POST" : "GET", body: JSON.stringify(body),
  }), env);
}

function bind(env, id, setup_key, token = TOKEN, original) {
  return call(env, "/api/machines", { id, name: "computer", setup_key, token }, original);
}

test("shared codes are single use, cannot overwrite identities or claim a reserved host", async context => {
  const { env, issue } = fixture(context);
  issue("first");
  issue("other");
  assert.equal((await bind(env, HOST, "first")).status, 200);
  assert.equal((await bind(env, OTHER, "first")).status, 403);
  const next = "d".repeat(64);
  assert.equal((await bind(env, HOST, "other", next)).status, 409);
  env.HOSTED_ALLOWED_MACHINES = HOST + "," + OTHER;
  assert.equal((await bind(env, OTHER, "other")).status, 409);
  assert.equal((await bind(env, HOST, "other", next, TOKEN)).status, 200);
  assert.equal((await call(env, "/api/machines/" + HOST + "/setup", {}, TOKEN)).status, 401);
  assert.equal((await call(env, "/api/machines/" + HOST + "/setup", {}, next)).status, 200);
});

test("simultaneous claims cannot redeem a code twice", async context => {
  const { env, issue } = fixture(context);
  issue("single");
  const responses = await Promise.all([bind(env, HOST, "single"), bind(env, OTHER, "single")]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 403]);
});

test("shared entry rejects expired codes without relying on the Docker cleanup", async context => {
  const { env, issue, sql } = fixture(context);
  issue("expired");
  sql.exec("UPDATE admin_setup SET created_at=unixepoch()-3601");
  assert.equal((await bind(env, HOST, "expired")).status, 403);
  assert.equal(sql.prepare("SELECT COUNT(*) AS total FROM local_machines").get().total, 0);
});

test("shared capacity also applies to outstanding codes but permits authenticated rebinds", async context => {
  const { env, issue } = fixture(context);
  env.MAX_MACHINES = "1";
  for (const key of ["first", "second", "renew"]) issue(key);
  assert.equal((await bind(env, HOST, "first")).status, 200);
  const full = await bind(env, OTHER, "second");
  assert.equal(full.status, 503);
  assert.equal((await full.json()).error, "capacity_reached");
  assert.equal((await bind(env, OTHER, "second")).status, 403);
  assert.equal((await bind(env, HOST, "renew")).status, 200);
});

test("shared admin hides and freezes profile, orders still reach the computer", async context => {
  const { env, sql, calls } = fixture(context);
  sql.exec("INSERT INTO site_admin (id,username,password_hash,created_at) VALUES (1,'private','!',0)");
  assert.equal((await (await call(env, "/api/admin")).json()).profile, null);
  assert.equal((await call(env, "/api/admin/profile", { username: "other" })).status, 403);
  assert.equal(sql.prepare("SELECT username FROM site_admin").get().username, "private");
  assert.equal((await call(env, "/o/" + HOST + "/" + "x".repeat(43) + "/api", {})).status, 200);
  assert.deepEqual(calls, [HOST]);
});

test("hosting checks parent at issue and redemption, discovery checks machine credentials", async context => {
  const { env, issue } = fixture(context);
  issue("first");
  await bind(env, HOST, "first");
  const setup = "/api/machines/" + HOST + "/setup";
  const discovery = "/api/entry?machine=" + HOST;
  env.HOSTED_ENTRY_URL = "https://vega.test";
  env.ENTRY_URL = "https://old.test";
  assert.equal((await call(env, setup, {}, TOKEN)).status, 403);
  assert.equal((await call(env, discovery, undefined, TOKEN)).status, 403);
  env.HOSTED_ALLOWED_MACHINES = HOST;
  assert.equal((await call(env, discovery)).status, 401);
  assert.equal((await (await call(env, discovery, undefined, TOKEN)).json()).entry_url, env.HOSTED_ENTRY_URL);
  const { setup_key } = await (await call(env, setup, {}, TOKEN)).json();
  env.HOSTED_ALLOWED_MACHINES = "";
  assert.equal((await bind(env, OTHER, setup_key)).status, 403);
  env.HOSTED_ALLOWED_MACHINES = HOST;
  assert.equal((await (await bind(env, OTHER, setup_key)).json()).parent, HOST);
  assert.equal((await bind(env, "e".repeat(32), setup_key)).status, 403);
});

test("failed child link rolls back the new machine without restoring a redeemed code", async context => {
  const { env, sql, issue } = fixture(context);
  issue("first");
  await bind(env, HOST, "first");
  env.HOSTED_ALLOWED_MACHINES = HOST;
  const { setup_key } = await (await call(env, "/api/machines/" + HOST + "/setup", {}, TOKEN)).json();
  sql.exec("CREATE TRIGGER reject_link BEFORE INSERT ON machine_parents BEGIN SELECT RAISE(ABORT,'write failed'); END");
  assert.equal((await bind(env, OTHER, setup_key)).status, 500);
  assert.equal(sql.prepare("SELECT id FROM local_machines WHERE id=?").get(OTHER), undefined);
  sql.exec("DROP TRIGGER reject_link");
  assert.equal((await bind(env, OTHER, setup_key)).status, 403);
});

test("fixed host pins login, status and shares despite query or cookie, including two approved machines", async context => {
  const { env, calls } = fixture(context);
  env.HOSTED_ALLOWED_MACHINES = HOST + ", " + OTHER;
  const headers = { "X-CoDiscuss-Hosted-Machine": HOST, Cookie: "codiscuss_machine=" + OTHER };
  const get = path => entry.fetch(new Request("https://vega.test" + path, { headers }), env);
  assert.equal((await get("/?m=" + OTHER)).status, 200);
  assert.equal((await get("/_codiscuss/status?machine=" + OTHER)).status, 200);
  const share = machine => get("/cloud-share/" + machine + "/user/" + TOKEN);
  assert.equal((await share(OTHER)).status, 404);
  assert.equal((await share(HOST)).status, 200);
  env.HOSTED_ALLOWED_MACHINES = OTHER;
  assert.equal((await get("/")).status, 403);
  assert.equal((await share(HOST)).status, 403);
  assert.deepEqual(calls, [HOST, HOST, HOST]);
});

test("machine and global budgets cover separate requests, private entry ignores limits", async context => {
  const { env } = fixture(context);
  env.RATE_LIMIT_GLOBAL_RPM = "2";
  env.RATE_LIMIT_PER_MACHINE_RPM = "1";
  const key = machine => call({ ...env }, "/api/guest/" + machine + "/key");
  assert.equal((await key(HOST)).status, 404);
  assert.equal((await key(HOST)).status, 429);
  assert.equal((await key(OTHER)).status, 404);
  assert.equal((await call(env, "/api/health")).status, 429);
  env.SHARED_RELAY = "0";
  assert.equal((await call(env, "/api/health")).status, 200);
});
