/**
 * A throwaway copy of the production database for tests: a real Postgres loaded with the SQL in
 * supabase/, behind PostgREST, the same API layer Supabase uses. So row-level security, column
 * privileges, unique constraints, cascades and the 1000-row cap all behave as they do live.
 *
 * Needs the Postgres server programs, which GitHub's Ubuntu machines already have. PostgREST is
 * downloaded once (Linux x64) and its checksum verified; set POSTGREST_BIN to use another copy.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const POSTGREST_VERSION = "v14.1";
const POSTGREST_SHA256 = "bdab6ab3389ca0d6c1f3b8363491674dbca71875c3f30261d92d8fecdde35277";
const JWT_SECRET = "only-for-tests-only-for-tests-only-for-tests";

/** Every script that has been run on the live database, in a working order. */
export const BASE_SQL = [
  "schema.sql",
  "migration_plaid.sql",
  "migration_splits.sql",
  "migration_is_transfer.sql",
  "migration_manual_category.sql",
  "migration_last_synced.sql",
  "migration_display_name.sql",
  "migration_fix_rls.sql",
  "migration_account_privacy.sql",
  "migration_categories.sql",
  "migration_custom_categories.sql",
  "migration_remove_credit_card_category.sql",
  "migration_join_couple.sql",
  "migration_security_fixes.sql",
  "migration_account_holder_privacy.sql",
  "migration_reset_privacy_policies.sql",
  "migration_card_replacement.sql",
];

// What Supabase sets up before any of our SQL runs, as far as our SQL relies on it.
const SUPABASE_SQL = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  create role authenticator login noinherit;
  grant anon, authenticated, service_role to authenticator;
  create schema auth;
  create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}');
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claims', true)::json ->> 'sub', '')::uuid
  $$;
  grant usage on schema auth, public to anon, authenticated, service_role;
  alter default privileges in schema public
    grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public
    grant execute on functions to anon, authenticated, service_role;
`;

function postgresBinDir() {
  const base = "/usr/lib/postgresql";
  const versions = existsSync(base) ? readdirSync(base).sort((a, b) => b - a) : [];
  const found = versions.map((v) => join(base, v, "bin")).find((d) => existsSync(join(d, "initdb")));
  if (!found) throw new Error("Postgres server programs not found (install the postgresql package)");
  return found;
}

function postgrestBin() {
  if (process.env.POSTGREST_BIN) return process.env.POSTGREST_BIN;
  const dir = join(ROOT, "node_modules/.cache/postgrest", POSTGREST_VERSION);
  const bin = join(dir, "postgrest");
  if (existsSync(bin)) return bin;
  mkdirSync(dir, { recursive: true });
  const archive = join(dir, "postgrest.tar.xz");
  execFileSync("curl", ["-sSfL", "--retry", "3", "-o", archive,
    `https://github.com/PostgREST/postgrest/releases/download/${POSTGREST_VERSION}/postgrest-${POSTGREST_VERSION}-linux-static-x86-64.tar.xz`]);
  const sha = createHash("sha256").update(readFileSync(archive)).digest("hex");
  if (sha !== POSTGREST_SHA256) {
    rmSync(archive);
    throw new Error(`PostgREST download has an unexpected checksum: ${sha}`);
  }
  execFileSync("tar", ["-xf", archive, "-C", dir]);
  rmSync(archive);
  return bin;
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

function jwt(claims) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode(claims)}`;
  return `${body}.${createHmac("sha256", JWT_SECRET).update(body).digest("base64url")}`;
}

async function waitFor(what, check) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

export async function startDatabase() {
  const bin = postgresBinDir();
  const rest = postgrestBin();
  const dir = mkdtempSync(join(tmpdir(), "twogether-db-"));
  // Postgres refuses to run as root, which is what containers usually are.
  let as = {};
  if (process.getuid() === 0) {
    const id = (flag) => Number(execFileSync("id", [flag, "postgres"]));
    as = { uid: id("-u"), gid: id("-g") };
    chownSync(dir, as.uid, as.gid);
  }
  const [pgPort, restPort] = [await freePort(), await freePort()];
  const data = join(dir, "data");
  const opts = { ...as, cwd: dir, stdio: ["pipe", "pipe", "pipe"] };
  const psqlArgs = ["-h", "127.0.0.1", "-p", String(pgPort), "-U", "postgres", "-qAtX", "-v", "ON_ERROR_STOP=1"];

  /** Runs SQL as the database owner, like Supabase's SQL editor. Returns the output. */
  const sql = (text) =>
    execFileSync(join(bin, "psql"), psqlArgs, { ...opts, input: text, encoding: "utf8" }).trim();
  const runFile = (name) => sql(readFileSync(join(ROOT, "supabase", name), "utf8"));

  let api;
  const stop = async () => {
    api?.kill();
    try {
      execFileSync(join(bin, "pg_ctl"), ["-D", data, "-m", "immediate", "-w", "stop"], opts);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  execFileSync(join(bin, "initdb"), ["-D", data, "-U", "postgres", "-A", "trust", "-E", "UTF8", "--no-sync"], opts);
  execFileSync(join(bin, "pg_ctl"),
    ["-D", data, "-w", "-l", join(dir, "log"), "-o", `-p ${pgPort} -h 127.0.0.1 -k ${dir} -F`, "start"],
    { ...opts, stdio: "ignore" });

  try {
    sql(SUPABASE_SQL);
    for (const file of BASE_SQL) runFile(file);
    // Exists on the live database, but no script creates it until migration_private_bank_tokens.
    sql("alter table public.cards add column plaid_sync_cursor text;");

    api = spawn(rest, [], {
      stdio: "ignore",
      env: {
        PGRST_DB_URI: `postgres://authenticator@127.0.0.1:${pgPort}/postgres`,
        PGRST_DB_SCHEMAS: "public",
        PGRST_DB_ANON_ROLE: "anon",
        PGRST_DB_MAX_ROWS: "1000",
        PGRST_JWT_SECRET: JWT_SECRET,
        PGRST_SERVER_HOST: "127.0.0.1",
        PGRST_SERVER_PORT: String(restPort),
      },
    });
    const url = `http://127.0.0.1:${restPort}`;

    /** `intercept(method, path)` may return a message to make that request fail. */
    const client = (token, intercept) =>
      createClient(url, "test", {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: (input, init) => {
            const path = String(input).replace(`${url}/rest/v1`, "");
            const problem = intercept?.(init?.method ?? "GET", path);
            if (problem) {
              return Promise.resolve(
                new Response(JSON.stringify({ code: "TEST", message: problem }), { status: 500 })
              );
            }
            const headers = new Headers(init?.headers);
            headers.delete("authorization");
            if (token) headers.set("authorization", `Bearer ${token}`);
            return fetch(url + path, { ...init, headers });
          },
        },
      });

    const db = {
      sql,
      runFile,
      stop,
      admin: (intercept) => client(jwt({ role: "service_role" }), intercept),
      as: (userId, intercept) => client(jwt({ role: "authenticated", sub: userId }), intercept),
      anon: () => client(null),
      /** Waits until the API has noticed a schema change. */
      waitForTable: (table) =>
        waitFor(`table ${table}`, async () => !(await db.admin().from(table).select("*").limit(1)).error),
      /** Creates a household with one or two members. */
      household(members = 1) {
        const coupleId = randomUUID();
        const users = Array.from({ length: members }, () => randomUUID());
        sql(`insert into public.couples (id) values ('${coupleId}');
          ${users.map((id) => `
            insert into auth.users (id, email) values ('${id}', '${id}@example.com');
            update public.profiles set couple_id = '${coupleId}' where id = '${id}';`).join("")}`);
        return { coupleId, users };
      },
    };
    await db.waitForTable("cards");
    return db;
  } catch (err) {
    await stop();
    throw err;
  }
}
