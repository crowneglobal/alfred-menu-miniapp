import { getRocstarsStaticCronContract } from '/opt/homebrew/lib/node_modules/openclaw/dist/rocstars-static-cron-contracts.mjs';
import { describeManualParams, describeManualPayload } from './manual-payload.js';
import { validatedCronScriptTool, validateCronScriptPayload, STRATEGY_JOB, STRATEGY_SESSION } from './cron-script-provenance.js';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, unlinkSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeCronDestination } from './cron-provenance.js';

// One immutable preflight admission per trusted tool call. Disk-backed because
// native tool hooks and Gateway transport may live in different workers.
const directory = join(process.env.HOME || '', 'AlfredCode/Alfred-System/extensions/outbound-spam-guard/manual-preflight');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const optionalId = value => value == null || value === '' ? null : String(value);
function identity(sessionKey, toolCallId) {
  if (typeof sessionKey !== 'string' || !sessionKey.startsWith('agent:')
      || typeof toolCallId !== 'string' || !toolCallId) return null;
  return hash([sessionKey, toolCallId]);
}
function binding(destination, content, replyTo) {
  return hash([destination, content, optionalId(replyTo)]);
}
export function issueManualPreflight({ event, ctx, decision, isAutomation, cronDedupReserved = true }) {
  const params = event?.params;
  if (!isAutomation || !decision.allow || decision.dryRun || decision.reason.startsWith('error_')) return;
  const isRich = Boolean(params?.media || params?.mediaUrl || params?.mediaUrls?.length || params?.buffer || params?.presentation || params?.voiceText);
  const strategyProof = isRich ? validatedCronScriptTool(event, ctx) : null;
  const payload = strategyProof ? validateCronScriptPayload(strategyProof, describeManualParams(params)) : null;
  if (isRich ? !payload : typeof params?.message !== 'string') return;
  const id = identity(ctx?.sessionKey, event.toolCallId ?? ctx?.toolCallId);
  const rawTarget = String(params.target ?? '');
  const channel = params.channel || 'telegram';
  const destination = normalizeCronDestination(channel, rawTarget, params.threadId);
  if (!id || !destination || destination.channel !== 'telegram') return;
  const receipt = {
    digest: binding(destination, payload ? payload.digest : params.message, params.replyTo ?? params.reply_to),
    ...(payload ? strategyProof.jobId === STRATEGY_JOB
      ? { payloadKind: "strategy-media-v1", strategyJobId: STRATEGY_JOB }
      : { payloadKind: "static-vision-media-v1", staticJobId: strategyProof.jobId, scriptSha256: strategyProof.scriptSha256 } : {}),
    accountId: optionalId(params.accountId), reason: decision.reason,
    cronDedupReserved: cronDedupReserved === true,
    quoteText: typeof params.quoteText === 'string' ? params.quoteText : null,
    createdAt: Date.now(),
  };
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  let retained = 0;
  for (const file of readdirSync(directory)) {
    if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
    try {
      const path = join(directory, file);
      if (Date.now() - statSync(path).mtimeMs > 3600000) unlinkSync(path);
      else retained++;
    } catch { /* Another worker consumed it. */ }
  }
  if (retained >= 1000) return;
  try { writeFileSync(join(directory, id + '.json'), JSON.stringify(receipt), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
}
export function consumeManualPreflight(event, ctx, onReject) {
  // Diagnostic enums carry no content, token, path or account value. The caller
  // emits one only when the final sending gate blocks; this is not authority.
  const reject = reason => { onReject?.(reason); return null; };
  const proof = ctx?.cronDelivery;
  if (!proof) return reject('proof_absent');
  if (proof.kind !== 'cron-manual-v1') return reject('proof_kind');
  if (proof.scheduled !== true
      || typeof proof.content !== 'string' || typeof proof.agentId !== 'string'
      || !proof.sourceSessionKey?.startsWith(`agent:${proof.agentId}:`)) return reject('proof_invalid');
  const id = identity(proof.sourceSessionKey, proof.toolCallId);
  if (!id) return reject('proof_identity');
  const actual = normalizeCronDestination(ctx.channelId, event.to ?? ctx.conversationId, event.threadId ?? event.metadata?.threadId);
  const expected = normalizeCronDestination(proof.channel, proof.to, proof.threadId);
  if (!actual || !expected || actual.channel !== 'telegram'
      || JSON.stringify(actual) !== JSON.stringify(expected)) return reject('binding_destination');
  if (optionalId(proof.accountId) !== optionalId(ctx.accountId)) return reject('binding_account');
  if (!proof.hasMedia && event.content !== proof.content) return reject('binding_content');
  if (optionalId(event.replyToId) !== optionalId(proof.replyToId)) return reject('binding_reply');
  try {
    const path = join(directory, id + '.json');
    const receipt = JSON.parse(readFileSync(path, 'utf8'));
    if (Date.now() - receipt.createdAt > 3600000 || Date.now() < receipt.createdAt) return reject('receipt_expired');
    let payload;
    if (proof.hasMedia) {
      const contract = receipt.payloadKind === 'static-vision-media-v1' ? getRocstarsStaticCronContract(receipt.staticJobId) : null;
      if (contract) {
        if (receipt.scriptSha256 !== contract.scriptSha256 || proof.agentId !== 'main'
            || proof.sourceSessionKey !== `agent:main:cron:${contract.jobId}:trigger`
            || actual.channel !== contract.channel || actual.conv !== contract.target
            || actual.threadId !== contract.topic || ctx.accountId !== contract.account) return reject('static_scope');
      } else if (receipt.payloadKind !== 'strategy-media-v1' || receipt.strategyJobId !== STRATEGY_JOB
          || proof.agentId !== 'main' || proof.sourceSessionKey !== STRATEGY_SESSION
          || actual.conv !== '-1003709395725' || actual.threadId !== '1' || ctx.accountId !== 'default') return reject('strategy_scope');
      let expectedPayload, actualValue;
      try {
        expectedPayload = describeManualPayload(JSON.parse(proof.payloadJson));
        actualValue = JSON.parse(ctx.cronPayloadJson);
        payload = describeManualPayload(actualValue);
      } catch { return reject('strategy_payload'); }
      if (!expectedPayload || !payload || expectedPayload.digest !== payload.digest
          || event.content !== (actualValue.text ?? '')) return reject('strategy_payload_binding');
      if (contract && !validateCronScriptPayload({jobId: contract.jobId, scriptSha256: receipt.scriptSha256}, payload)) return reject('static_asset');
    } else if (receipt.payloadKind) return reject('strategy_media_missing');
    if (receipt.digest !== binding(actual, payload ? payload.digest : event.content, event.replyToId)) return reject('receipt_binding');
    if (receipt.accountId !== null && receipt.accountId !== optionalId(ctx.accountId)) return reject('receipt_account');
    // Unlink must succeed: only one concurrent consumer can use this admission.
    unlinkSync(path);
    return {
      ...actual, sessionKey: proof.sourceSessionKey, isReply: event.replyToId != null,
      replyTo: event.replyToId ?? null, quoteText: receipt.quoteText,
      verifiedAutomation: true,
      ...(payload ? { content: payload.dedupContent } : {}),
      sameAttemptCronDedup: receipt.cronDedupReserved !== false
        && ['automation', 'cron_own_target', 'reply_quote'].includes(receipt.reason),
      sameAttemptRateReservation: ['allowlisted_under_cap', 'standing_allowlist_under_cap'].includes(receipt.reason),
    };
  } catch (error) { return reject(error?.code === 'ENOENT' ? 'receipt_missing' : 'receipt_unreadable'); }
}
