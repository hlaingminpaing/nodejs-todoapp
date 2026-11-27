#!/usr/bin/env node
// Validates the environment variables documented in README.md / RDS_SETUP.md.
// Usage: npm run check-env            (reads .env if present, real env wins)
//        node scripts/check-env.js path/to/file.env
const fs = require("fs");
const path = require("path");

const file = path.resolve(process.argv[2] || path.join(__dirname, "..", ".env"));
const env = {};
if (fs.existsSync(file)) {
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  console.log(`Loaded ${path.relative(process.cwd(), file) || file}`);
} else {
  console.log(`No env file at ${file} - checking process environment only`);
}
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;

const errors = [];
const warnings = [];
const ok = (name, shown) => console.log(`  OK    ${name}=${shown}`);
const isPort = (v) => /^\d+$/.test(v) && +v >= 1 && +v <= 65535;
const mask = (v) => (v.length <= 4 ? "****" : v.slice(0, 2) + "****");

function check(name, { required = false, def, test, hint, secret = false } = {}) {
  const v = env[name];
  if (v === undefined || v === "") {
    if (required) errors.push(`${name} is missing${hint ? ` (${hint})` : ""}`);
    else if (def !== undefined) console.log(`  --    ${name} not set, default ${def}`);
    return;
  }
  if (test && !test(v)) return errors.push(`${name}="${secret ? mask(v) : v}" is invalid${hint ? ` (${hint})` : ""}`);
  ok(name, secret ? mask(v) : v);
}

console.log("\nApplication variables:");
check("PORT", { def: 3000, test: isPort, hint: "1-65535" });
check("DB_HOST", { required: true, hint: "db (compose) or RDS endpoint" });
check("DB_PORT", { def: 5432, test: isPort, hint: "1-65535" });
check("DB_NAME", { required: true, hint: "todo" });
check("DB_USER", { required: true });
check("DB_PASSWORD", { required: true, secret: true });
check("DB_SSL", { def: "disable", test: (v) => ["disable", "require", "verify-full"].includes(v.toLowerCase()), hint: "disable | require | verify-full" });
check("DB_POOL_MAX", { def: 5, test: (v) => /^\d+$/.test(v) && +v >= 1, hint: "positive integer" });
check("POSTGRES_IMAGE", { def: "postgres:18.6-alpine", test: (v) => /^(.+\/)?postgres:[\w.-]+$/.test(v), hint: "e.g. postgres:18.6-alpine" });
check("DB_SSL_CA",{ test: (v) => fs.existsSync(path.resolve(v)), hint: "file not found" });

// Consistency rules from the docs
const host = env.DB_HOST || "";
const ssl = (env.DB_SSL || "disable").toLowerCase();
if (/\.rds\.amazonaws\.com$/i.test(host) && ssl !== "verify-full")
  warnings.push(`DB_HOST is an RDS endpoint but DB_SSL=${ssl} - README uses verify-full on RDS`);
if (["db", "localhost", "127.0.0.1"].includes(host) && ssl === "verify-full")
  warnings.push(`DB_SSL=verify-full with local DB_HOST=${host} - local PostgreSQL has no TLS, use disable`);
if (/\.rds\.amazonaws\.com$/i.test(host) && env.DB_PASSWORD === "todo-local-only")
  warnings.push("DB_PASSWORD is the local default while DB_HOST points at RDS");
if (["localhost", "127.0.0.1"].includes(host) && env.DB_PORT === "5432")
  warnings.push("compose publishes PostgreSQL on host port 5433 - use DB_PORT=5433 for npm start on the host");

console.log("");
for (const w of warnings) console.log(`  WARN  ${w}`);
for (const e of errors) console.log(`  FAIL  ${e}`);
console.log(errors.length ? `\n${errors.length} error(s), ${warnings.length} warning(s)` : `\nAll required values OK (${warnings.length} warning(s))`);
process.exit(errors.length ? 1 : 0);
