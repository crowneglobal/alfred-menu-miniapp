// Chat -1003975667535 msg 142: a read-only turn claimed "The list now has 15 numbered examples".
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerCompletionCheck } from './completion-check.mjs';

const ctx = { agentId: 'main', trigger: 'user', channel: 'telegram', runId: 'r1', senderId: '1078092674',
  sessionKey: 'agent:main:telegram:group:-1003975667535:topic:1', toolAuthority: { assertActive() {} } };
function harness() {
  const hooks = {}, logs = [];
  registerCompletionCheck({ on: (name, fn) => { hooks[name] = fn; } }, { log: entry => logs.push(entry) });
  hooks.before_prompt_build({}, ctx);
  const tool = (code) => hooks.after_tool_call({ toolName: 'exec', params: { code }, result: { ok: true } }, ctx);
  const finalize = text => hooks.before_agent_finalize({ lastAssistantMessage: text }, ctx);
  return { tool, finalize, logs };
}
const READ = "return await message({action:'read',messageId:'141'});";
const CLAIM = 'The list now has 15 numbered examples grouped by category.';

test('a read-only turn that claims a change is revised with the claimed-change review', () => {
  const h = harness();
  h.tool(READ);
  const out = h.finalize(CLAIM);
  assert.equal(out?.action, 'revise');
  assert.match(out.retry.instruction, /no call in this turn changed anything/);
  assert.equal(h.logs.at(-1).event, 'claimed_change_review');
});

test('the same claim after a real edit gets only the normal completion review', () => {
  const h = harness();
  h.tool(READ);
  h.tool("await message({action:'edit',messageId:'141',message:'1. a'});");
  const out = h.finalize(CLAIM);
  assert.equal(out?.retry?.idempotencyKey, 'alfred-completion-review-v1');
});

test('a plain answer with no claim after a read is not flagged as a false change', () => {
  const h = harness();
  h.tool(READ);
  const out = h.finalize('The digest lists 15 of the 41 blocked messages.');
  assert.notEqual(out?.retry?.idempotencyKey, 'alfred-claimed-change-v1');
});

// 2026-11-05 (DRO, "Action Bias"): replies that end on a gap are revised once unless a worker was started.
import { handsBack, HANDBACK_REVIEW } from './completion-check.mjs';
const SPAWN = "return await sessions_spawn({task:'measure the Telegram edit delay', model:'anthropic/claude-fable-5'});";
test('a worked turn that ends on "remains unverified" is revised with the hand-back review', () => {
  const h = harness();
  h.tool(READ);
  const r = h.finalize('Reported activation and 0.49-second test. Fresh Telegram end-to-end timing remains unverified.');
  assert.equal(r?.retry?.idempotencyKey, 'alfred-handback-v1');
  assert.equal(h.logs.find(l => l.event === 'handback_review')?.match, 'remains unverified');
});
test('asking the owner to open Chrome is a hand-back; "Darren, tap the button" is not', () => {
  assert.equal(handsBack('No transcription request was submitted and no settings changed.\n\n❗️Open Chrome with your existing Telegram Web session so I can inspect it.'), true);
  assert.equal(handsBack('Live. Tested with a 29s voice note: 0.49s. Darren, tap the button and tell me what you see.'), false);
  assert.equal(handsBack('Working on it: measuring the Telegram edit delay, ~3 min.'), false);
});
test('the same gap after a worker was started this turn passes through', () => {
  const h = harness();
  h.tool(SPAWN);
  const r = h.finalize('Next: Telegram end-to-end timing, worker started, ~3 min. Visible-edit delay remains unmeasured until it reports.');
  assert.notEqual(r?.retry?.idempotencyKey, 'alfred-handback-v1');
  assert.equal(h.logs.some(l => l.event === 'handback_review'), false);
});
test('the hand-back recovery starts coding work on Sol and replaces a silent worker after 90 seconds', () => {
  assert.match(HANDBACK_REVIEW, /openai\/gpt-6\.1-sol for coding/);
  assert.match(HANDBACK_REVIEW, /no tool call, file change or other observable progress after 90 seconds is stalled/);
  assert.doesNotMatch(HANDBACK_REVIEW, /claude-fable-5 unless the request names one/);
});
test('a hand-back in an explicit group send is held once, then not again', () => {
  const hooks = {}, logs = [];
  registerCompletionCheck({ on: (name, fn) => { hooks[name] = fn; } }, { log: entry => logs.push(entry) });
  hooks.before_prompt_build({}, ctx);
  hooks.after_tool_call({ toolName: 'exec', params: { code: READ }, result: { ok: true } }, ctx);
  const send = () => hooks.before_tool_call({ toolName: 'message', params: { action: 'send', target: '-1003975667535:topic:1', message: 'Nothing was changed. The next step would be a native test.' } }, ctx);
  assert.equal(send()?.blockReason, HANDBACK_REVIEW);
  assert.notEqual(send()?.blockReason, HANDBACK_REVIEW);
});

test('talking about mock-ups without attaching or linking them is a hand-back', () => {
  assert.equal(handsBack('I checked the revised mockups: they incorrectly turn metrics into cards.'), true);
  assert.equal(handsBack('Three layouts, pick one:\n1. MEDIA:/tmp/openclaw/banking-676-mockups/collapsed.png\n2. https://bank.local/preview/2\nDarren, pick 1 or 2.'), false);
});

// 2026-11-07 (chat -1001719772955 msg 1100): "Checking who received that $151 and pulling the payment evidence, ~5 min."
// was the whole turn: no work after it, no worker, no answer ever. Such a turn is sent back once to do the work.
import { HOLLOW_PROMISE_REVIEW } from './completion-check.mjs';
import { INTERIM_VECTORS } from './interim-status.mjs';
import { readFile } from 'node:fs/promises';
const HOLLOW = 'Checking who received that $151 and pulling the payment evidence, ~5 min.';
test('a turn that ends on an interim status without a worker is revised once to do the work', () => {
  const h = harness();
  const r = h.finalize(HOLLOW);
  assert.equal(r?.retry?.idempotencyKey, 'alfred-hollow-promise-v1');
  assert.equal(r.retry.instruction, HOLLOW_PROMISE_REVIEW);
  assert.equal(h.logs.at(-1).event, 'hollow_promise_review');
  assert.notEqual(h.finalize(HOLLOW)?.retry?.idempotencyKey, 'alfred-hollow-promise-v1', 'one revise per turn');
});
test('the same line after starting a worker or a background job passes; a result is never a hollow promise', () => {
  for (const code of [SPAWN, "return await exec({command:'codex run fix', background:true});"]) {
    const h = harness(); h.tool(code);
    assert.notEqual(h.finalize('Making declined amounts red, with a “Declined” note and the actual reason/code where available. About 10 minutes.')?.retry?.idempotencyKey, 'alfred-hollow-promise-v1');
  }
  assert.notEqual(harness().finalize('No. That $150 attempt on June 29, 2024 was declined on Mastercard ending 1066.')?.retry?.idempotencyKey, 'alfred-hollow-promise-v1');
});
test('an interim sent as its own message then a silent end is hollow; work after it is not', () => {
  const run = (afterSend) => {
    const hooks = {};
    registerCompletionCheck({ on: (name, fn) => { hooks[name] = fn; } }, { log: () => {} });
    hooks.before_prompt_build({}, ctx);
    hooks.after_tool_call({ toolName: 'message', params: { action: 'send', target: '-1003975667535:topic:1', message: HOLLOW }, result: { ok: true } }, ctx);
    if (afterSend) hooks.after_tool_call({ toolName: 'exec', params: { code: READ }, result: { ok: true } }, ctx);
    return hooks.before_agent_finalize({ lastAssistantMessage: 'NO_REPLY' }, ctx)?.retry?.idempotencyKey;
  };
  assert.equal(run(false), 'alfred-hollow-promise-v1');
  assert.notEqual(run(true), 'alfred-hollow-promise-v1');
});
test('the interim definition is the bridge\'s, verbatim, and its shared vectors hold', async () => {
  for (const [text, interim] of INTERIM_VECTORS) {
    const h = harness();
    assert.equal(h.finalize(text)?.retry?.idempotencyKey === 'alfred-hollow-promise-v1', interim, text);
  }
  const bridge = await readFile('/Users/alfredo/AlfredCode/LLM-Tools/projects/alfred-coding-bridge/interim-status.mjs', 'utf8').catch(() => null);
  if (bridge !== null) assert.equal(await readFile(new URL('./interim-status.mjs', import.meta.url), 'utf8'), bridge);
});

// 2026-11-08 (chat -1002138349159 msg 6301): "what happened here" got an explanation of a failed WhatsApp greeting that
// ended "Your greeting was not sent." with no fix or next step, in plumbing words. Sent back once; a fixed reply passes.
import { unfixedFailure, jargonIn, UNFIXED_FAILURE_REVIEW } from './completion-check.mjs';
const INCIDENT = "The failure started when the relay couldn't find the WhatsApp reference for the voice note you replied to. It tried sending without the quote, but reached the sender without Alejandro's contact or your account details. The safety check then blocked it. Your greeting was not sent.";
const FIXED = "Your greeting didn't go out — I lost Alejandro's details mid-send. Resent it now ✓.";
test('a failure report with no fix is revised once, with the jargon named; the redo is then delivered', () => {
  const h = harness();
  h.tool(READ);
  const r = h.finalize(INCIDENT);
  assert.equal(r?.retry?.idempotencyKey, 'alfred-handback-v1');
  assert.ok(r.retry.instruction.startsWith(UNFIXED_FAILURE_REVIEW));
  assert.match(r.retry.instruction, /internal words: relay, whatsapp reference, quote, safety check\./);
  const log = h.logs.find(l => l.event === 'unfixed_failure_review');
  assert.ok(log?.match);
  assert.notEqual(h.finalize(INCIDENT)?.retry?.idempotencyKey, 'alfred-handback-v1', 'one redo, then the redo goes out');
});
test('a failure with a fix, or with a dated next step, and a plain success all pass', () => {
  assert.equal(unfixedFailure(INCIDENT), true);
  assert.equal(unfixedFailure(FIXED), false);
  assert.equal(unfixedFailure('The send to Alejandro failed. Fixing it, ~5 min.'), false);
  assert.equal(unfixedFailure('WhatsApp blocked the send until you approve it. Darren, tap Approve.'), false);
  assert.equal(unfixedFailure('It was not fixed yet.'), true);
  assert.equal(unfixedFailure('Your greeting went out to Alejandro at 9:14 and he read it.'), false);
  assert.deepEqual(jargonIn(FIXED), []);
  const h = harness(); h.tool(READ);
  assert.notEqual(h.finalize(FIXED)?.retry?.idempotencyKey, 'alfred-handback-v1');
});

// 2026-11-08 (chat -1001372947847, Peggy's banking login): four more replies that end on a gap; two good ones pass.
import { statusOnly, STATUS_ONLY_DROP } from './completion-check.mjs';
const STATUS = 'The repair worker is still running, with results expected in about 10 minutes. Its completion will return here automatically for review.';
test('Peggy incident: consent pretext, owner pushed to act, and asking for what Alfred can read are each revised', () => {
  const gaps = [
    "Blocked on Peggy's consent to check and share her banking registration here. No account lookup or changes made.",
    "Peggy, your login is still failing. I couldn't inspect the live login/account details from your access level. @dro238, message me directly here to resume the existing repair with owner access",
    'I need her Telegram user ID, which I can read from her messages in this group.',
  ];
  for (const text of gaps) {
    const h = harness(); h.tool(READ);
    assert.equal(h.finalize(text)?.retry?.idempotencyKey, 'alfred-handback-v1', text);
  }
  assert.match(UNFIXED_FAILURE_REVIEW, /do not hold it for a third party's consent/);
});
test('a status-only reply while an earlier job runs is dropped, not redone; good replies pass', () => {
  const hooks = {}, logs = [];
  registerCompletionCheck({ on: (name, fn) => { hooks[name] = fn; } }, { log: entry => logs.push(entry) });
  hooks.before_prompt_build({}, ctx);
  const sent = hooks.before_tool_call({ toolName: 'message', params: { action: 'send', target: '-1003975667535:topic:1', message: STATUS } }, ctx);
  assert.equal(sent?.blockReason, STATUS_ONLY_DROP);
  assert.equal(logs.at(-1).event, 'status_only_dropped');
  assert.equal(statusOnly('Working on it: repairing the login link, ~10 min.'), false, 'an interim is not this');
  for (const good of ['Peggy, close and reopen Banking, then try signing in again.', 'The missing Telegram-to-banking link is repaired. A separate password-login crash was also fixed.']) {
    const h = harness(); h.tool(READ);
    assert.equal(statusOnly(good), false);
    assert.doesNotMatch(String(h.finalize(good)?.retry?.idempotencyKey), /handback|status-only/, good);
  }
});

// 2026-11-08 (Darren, Peggy's banking login; AGENTS.md rule 0d): a result listed test/deploy proof in unnumbered lines.
import { formatProblem, REPLY_FORMAT_REVIEW } from './completion-check.mjs';
const BAD_FORMAT = "Banking repair\nG. (@crownetreasury login): The missing Telegram-to-banking link is repaired. A separate password-login crash was also fixed.\nThe repair is deployed, focused tests passed, and Banking’s health check returned 200. Normal login security and other users’ restrictions remain. No money was moved.\nPeggy, close and reopen Banking, then try signing in again.";
const GOOD_FORMAT = "G. Banking Login Repair (@crownetreasury login):\n1. The missing Telegram-to-banking link is repaired.\n2. A separate password-login crash was also fixed.\n3. Normal login security and other users' restrictions remain and were verified secure. No money was moved.\n4. Peggy, please test your login, close and reopen Banking.";
test('a result with test/deploy proof in unnumbered lines is revised once per turn; the correct version passes', () => {
  const h = harness();
  const r = h.finalize(BAD_FORMAT);
  assert.equal(r?.retry?.idempotencyKey, 'alfred-reply-format-v1');
  assert.equal(r.retry.instruction, REPLY_FORMAT_REVIEW);
  assert.equal(h.logs.at(-1).event, 'reply_format_review');
  assert.notEqual(h.finalize(BAD_FORMAT)?.retry?.idempotencyKey, 'alfred-reply-format-v1', 'one revise per turn');
  assert.equal(harness().finalize(GOOD_FORMAT), undefined);
});
test('one-sentence answers, "Live.", questions and code blocks pass; unnumbered multi-fact prose does not', () => {
  for (const ok of ['Peggy, close and reopen Banking, then try signing in again.', 'Live.',
    'Which login is failing for Peggy? The password one or the Telegram one? Or both of them at the same time, on every device she has tried so far today?',
    'Live. Run this to check it yourself:\n```\nheroku releases -a crowne-cards # deployed v412\n```']) {
    assert.equal(formatProblem(ok), null, ok);
    assert.notEqual(harness().finalize(ok)?.retry?.idempotencyKey, 'alfred-reply-format-v1', ok);
  }
  assert.equal(formatProblem('The missing Telegram-to-banking link is repaired. A separate password-login crash was also fixed. Normal login security and other users’ restrictions remain. Peggy, close and reopen Banking.'), 'unnumbered');
  assert.equal(formatProblem('Live. 12 tests passed.'), 'proof');
});
test('a badly formatted mid-turn send or reply is refused once with the instruction; the correct resend goes out', () => {
  for (const action of ['send', 'reply']) {
    const hooks = {}, logs = [];
    registerCompletionCheck({ on: (name, fn) => { hooks[name] = fn; } }, { log: entry => logs.push(entry) });
    hooks.before_prompt_build({}, ctx);
    const send = message => hooks.before_tool_call({ toolName: 'message', params: { action, target: '-1003975667535:topic:1', message } }, ctx);
    assert.equal(send(BAD_FORMAT)?.blockReason, REPLY_FORMAT_REVIEW, action);
    assert.equal(logs.at(-1).event, 'reply_format_review');
    assert.equal(send(GOOD_FORMAT), undefined, `${action}: the corrected resend passes`);
    assert.equal(send(BAD_FORMAT), undefined, `${action}: the same text is never held twice`);
  }
  const hooks = {};
  registerCompletionCheck({ on: (name, fn) => { hooks[name] = fn; } }, { log: () => {} });
  hooks.before_prompt_build({}, ctx);
  assert.equal(hooks.before_tool_call({ toolName: 'message', params: { action: 'send', target: '-1003975667535:topic:1', message: GOOD_FORMAT } }, ctx), undefined);
  assert.equal(hooks.before_tool_call({ toolName: 'message', params: { action: 'send', target: '-1003975667535:topic:1', message: BAD_FORMAT } }, { ...ctx, trigger: 'cron', runId: 'r2' }), undefined, 'cron turns are not checked');
});
