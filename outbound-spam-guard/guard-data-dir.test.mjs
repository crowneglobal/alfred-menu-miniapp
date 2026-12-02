import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateGuardData, resolveGuardDataDir, isFreshGatewayProcess, GUARD_DATA_FILES } from "./rules.js";

const GATEWAY = ["/opt/homebrew/opt/node/bin/node", "/opt/homebrew/lib/node_modules/openclaw/dist/index.js", "gateway", "--port", "1"];
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "guard-data-"));
  const program = join(home, "AlfredCode/Alfred-System", "extensions", "outbound-spam-guard");
  mkdirSync(program, { recursive: true });
  writeFileSync(join(program, "guard-log.jsonl"), "{\"t\":1}\n");
  writeFileSync(join(program, "addressed.json"), "{\"a\":1}");
  writeFileSync(join(program, "config.json"), "{}");
  writeFileSync(join(program, "rules.js"), "// program");
  return { home, program, data: join(home, "AlfredCode/Alfred-System", "state", "outbound-spam-guard") };
}

test("only a gateway process that has just started counts as fresh", () => {
  assert.equal(isFreshGatewayProcess(GATEWAY, 12), true);
  assert.equal(isFreshGatewayProcess(GATEWAY, 600), false, "a hot reload long after boot must not move records");
  assert.equal(isFreshGatewayProcess(["node", "/opt/homebrew/bin/openclaw", "plugins", "list"], 2), false);
  assert.equal(isFreshGatewayProcess(["node", "/opt/homebrew/bin/openclaw", "mcp", "serve"], 2), false);
});

test("a one-off command leaves the records where the running gateway writes them (the 2026-11-13 10:06am case)", () => {
  const { home, program } = fixture();
  assert.equal(resolveGuardDataDir({ programDir: program, home, env: {}, freshGateway: false }), program);
  assert.equal(readFileSync(join(program, "addressed.json"), "utf8"), "{\"a\":1}");
  assert.equal(existsSync(join(home, "AlfredCode/Alfred-System", "state")), false);
});

test("a fresh gateway moves the records out, keeps program files, and everyone follows the marker after", () => {
  const { home, program, data } = fixture();
  assert.equal(resolveGuardDataDir({ programDir: program, home, env: {}, freshGateway: true }), data);
  assert.deepEqual(readdirSync(program).sort(), ["config.json", "rules.js"]);
  assert.equal(readFileSync(join(data, "guard-log.jsonl"), "utf8"), "{\"t\":1}\n");
  assert.equal(readFileSync(join(data, "addressed.json"), "utf8"), "{\"a\":1}");
  assert.equal(resolveGuardDataDir({ programDir: program, home, env: {}, freshGateway: false }), data);
});

test("a second worker of the same boot and a repeat run change nothing", () => {
  const { program, data } = fixture();
  assert.equal(migrateGuardData(program, data), true);
  writeFileSync(join(data, "addressed.json"), "{\"a\":2}");
  writeFileSync(join(program, "addressed.json"), "{\"stale\":true}");
  assert.equal(migrateGuardData(program, data), true);
  assert.equal(readFileSync(join(data, "addressed.json"), "utf8"), "{\"a\":2}");
});

test("a failed move puts every record back and keeps using the program folder", () => {
  const { program, data } = fixture();
  // "config.json/x" cannot be read as a path (config.json is a file), so the second move fails after the first succeeded.
  assert.equal(migrateGuardData(program, data, ["guard-log.jsonl", "config.json/x"]), false);
  assert.equal(readFileSync(join(program, "guard-log.jsonl"), "utf8"), "{\"t\":1}\n");
  assert.equal(existsSync(join(data, "guard-log.jsonl")), false);
  assert.equal(existsSync(join(data, ".migrated")), false);
});

test("tests and an explicit override never touch the live records", () => {
  assert.equal(resolveGuardDataDir({ programDir: "/p", home: "/h", env: { NODE_TEST_CONTEXT: "1" }, freshGateway: true }), "/p");
  assert.equal(resolveGuardDataDir({ programDir: "/p", home: "/h", env: { SPAM_GUARD_DATA_DIR: "/x" }, freshGateway: true }), "/x");
  assert.ok(GUARD_DATA_FILES.includes("guard-log.jsonl") && !GUARD_DATA_FILES.includes("config.json"));
});
