// boot-registration-audit (Sami msg 2223, 2026-07-17): make plugin registration a
// checked boot invariant. Every boot this audits `openclaw plugins doctor` — the same
// faithful check that caught the safety-guardrails top-level-await drop — and asserts
// each expected guard/behavior extension printed "[name] registered ✓". Any missing
// extension = a silent load-failure = SEV-1 flag to Sami, no waiting to be asked.
//
// SHADOW-FIRST (config.shadow, default true): audit + log every boot, but suppress the
// outbound Sami alert until a few real boots confirm the parser reports all-registered
// on the happy path. Flip shadow=false on Sami's go to arm the live alert.
//
// NO top-level await here on purpose: the plugin loader (require/jiti) rejects an async
// ESM graph (ERR_REQUIRE_ASYNC_MODULE) even though `node --check` passes — that exact
// asymmetry is what silently dropped safety-guardrails across 3 boots on 2026-07-16.
import { appendFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { exec } from "child_process";

const DIR = dirname(fileURLToPath(import.meta.url));
const LOG_FILE = process.env.NODE_TEST_CONTEXT
  ? join(DIR, "audit.test.jsonl")
  : join(DIR, "audit-log.jsonl");

const DEFAULTS = {
  enabled: true,
  shadow: true, // shadow-first: audit + log, suppress the Sami alert until proven
  expected: ["outbound-spam-guard", "rules-enforcer", "safety-guardrails", "send-fallback"],
  doctorCommand: "/opt/homebrew/bin/openclaw plugins doctor",
  // 2026-11-17: the check took 224s on a busy Mac; at the old 60s limit it was cut off and read as "no guards".
  doctorTimeoutMs: 600000,
  bootDelayMs: 12000, // let all plugins finish loading before we shell out
  alertChatId: "-1003547617051",
  alertThreadId: "81",
  alertMention: "@Sami",
};

// Pure + testable: which expected extensions printed "[name] ... registered ✓".
export function parseDoctor(output, expected) {
  const text = String(output || "");
  const present = [];
  const missing = [];
  for (const name of expected) {
    const esc = String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // a loaded extension logs e.g. "[safety-guardrails] registered ✓" or
    // "[rules-enforcer] Plugin registered ✓"; a dropped one omits the line entirely.
    const re = new RegExp("\\[" + esc + "\\][^\\n]*registered\\s+✓");
    (re.test(text) ? present : missing).push(name);
  }
  return { present, missing, ok: missing.length === 0 };
}

// Pure + testable: did the time limit (or an outside signal) stop the check before it finished?
export function wasCutOff(err) {
  return !!err && (err.killed === true || (typeof err.signal === "string" && err.signal !== ""));
}

function logLine(obj) {
  try {
    appendFileSync(LOG_FILE, JSON.stringify({ t: new Date().toISOString(), ...obj }) + "\n", "utf-8");
  } catch { /* never throw from an auditor */ }
}

let didAudit = false;
let runtimeRef = null;

function readCfg(api) {
  // NOTE: api.config is the GLOBAL OpenClawConfig. This plugin's own
  // entries[id].config arrives as api.pluginConfig — reading api.config here
  // silently ignored every setting and pinned shadow=true across boots.
  const c = (api && api.pluginConfig) || {};
  const cfg = { ...DEFAULTS, ...c };
  if (!Array.isArray(cfg.expected) || cfg.expected.length === 0) cfg.expected = DEFAULTS.expected;
  if (typeof cfg.shadow !== "boolean") cfg.shadow = true;
  if (typeof cfg.bootDelayMs !== "number" || cfg.bootDelayMs < 0) cfg.bootDelayMs = DEFAULTS.bootDelayMs;
  return cfg;
}

async function sendAlert(text, cfg) {
  const loadAdapter = runtimeRef?.channel?.outbound?.loadAdapter;
  if (typeof loadAdapter !== "function") throw new Error("outbound adapter unavailable (runtime not captured)");
  const adapter = await loadAdapter("telegram");
  if (!adapter || typeof adapter.sendText !== "function") throw new Error("telegram outbound adapter has no sendText");
  return adapter.sendText({
    to: String(cfg.alertChatId),
    text,
    threadId: cfg.alertThreadId != null ? String(cfg.alertThreadId) : null,
  });
}

function runAudit(cfg) {
  if (didAudit) return; // once per process
  didAudit = true;
  exec(cfg.doctorCommand, { timeout: cfg.doctorTimeoutMs, env: process.env, maxBuffer: 8 * 1024 * 1024 },
    async (err, stdout, stderr) => {
      const output = String(stdout || "") + "\n" + String(stderr || "");
      // A hard spawn failure with no usable output means we could not verify at all. So does a check cut
      // off by the time limit: its partial output lists only the add-ons that had loaded so far, and reading
      // that as "guards missing" raised a false all-night alarm (2026-11-17 1:39am).
      if (err && (wasCutOff(err) || !/registered\s+✓/.test(output))) {
        logLine({ event: "audit_error", pid: process.pid, error: String(err?.message || err) });
        console.error("[boot-registration-audit] audit could not run:", err?.message || err);
        if (!cfg.shadow) {
          try {
            await sendAlert(`\u{1F6A8} SEV-1 boot audit could not run (pid ${process.pid}): ${String(err?.message || err)}. Plugin registration UNVERIFIED this boot. ${cfg.alertMention}`, cfg);
            logLine({ event: "alert_sent", kind: "audit_error" });
          } catch (e) { logLine({ event: "alert_failed", error: String(e?.message || e) }); }
        }
        return;
      }
      const r = parseDoctor(output, cfg.expected);
      // Every boot the log asserts REGISTERED (pass OR fail) — the invariant record.
      logLine({ event: "boot_registration_audit", pid: process.pid, expected: cfg.expected, present: r.present, missing: r.missing, ok: r.ok, shadow: cfg.shadow });
      console.log(`[boot-registration-audit] ${r.ok ? "OK ✓" : "FAIL"} — registered: ${r.present.join(", ") || "none"}${r.ok ? "" : " | MISSING: " + r.missing.join(", ")}`);
      if (!r.ok && !cfg.shadow) {
        const msg = `\u{1F6A8} SEV-1 boot-registration failure (pid ${process.pid}).\nNOT registered: ${r.missing.join(", ")}.\nGuard/behavior coverage is DOWN for these until reloaded + fixed. ${cfg.alertMention}`;
        try { await sendAlert(msg, cfg); logLine({ event: "alert_sent", kind: "missing", missing: r.missing }); }
        catch (e) { logLine({ event: "alert_failed", error: String(e?.message || e), missing: r.missing }); }
      }
    });
}

function register(api) {
  const cfg = readCfg(api);
  runtimeRef = api?.runtime || null;
  if (!cfg.enabled) { console.log("[boot-registration-audit] disabled"); return; }
  console.log(`[boot-registration-audit] registered ✓ (shadow=${cfg.shadow}, expected=${cfg.expected.length})`);
  // Only audit inside the real gateway process — never inside the `plugins doctor`
  // subprocess we spawn (would recurse) and never under the test runner.
  const argv = (process.argv || []).join(" ");
  const isGateway = argv.includes("gateway") && !argv.includes("doctor");
  if (isGateway && !process.env.NODE_TEST_CONTEXT) {
    const t = setTimeout(() => {
      try { runAudit(cfg); }
      catch (e) { logLine({ event: "error", where: "runAudit", error: String(e?.message || e) }); }
    }, cfg.bootDelayMs);
    t.unref?.();
  }
}

export default { register };
