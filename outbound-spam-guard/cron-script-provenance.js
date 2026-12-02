import { getRocstarsStaticCronContract } from '/opt/homebrew/lib/node_modules/openclaw/dist/rocstars-static-cron-contracts.mjs';
import { normalizeCronDestination } from './cron-provenance.js';

export const STRATEGY_JOB = 'c7a442ed-e37a-449e-8e14-e47bf5170bba';
export const STRATEGY_SESSION = `agent:main:cron:${STRATEGY_JOB}:trigger`;
export const STRATEGY_MEDIA = '/Users/alfredo/AlfredCode/LLM-Tools/strategy-daily.jpg';

// Authority is supplied by the host's revocable scope, never by tool arguments.
// Arguments only narrow that authority to the one reviewed image operation.
function exactKeys(value, keys) {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
export function validatedCronScriptTool(event, ctx) {
  const p = ctx?.cronScript;
  const contract = getRocstarsStaticCronContract(p?.jobId);
  const jobId = contract?.jobId ?? STRATEGY_JOB;
  const session = `agent:main:cron:${jobId}:trigger`;
  const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  if (p?.kind !== 'cron-script-tool-v1' || p.payloadKind !== 'script'
      || p.jobId !== jobId || p.agentId !== 'main'
      || p.sourceSessionKey !== session || ctx.sessionKey !== session
      || ctx.agentId !== 'main' || !new RegExp(`^cron-trigger:${jobId}:${uuid}$`, 'i').test(p.runId ?? '')
      || !p.toolCallId || p.runId !== ctx.runId || p.runId !== event?.runId
      || p.toolCallId !== ctx.toolCallId || p.toolCallId !== event?.toolCallId) return null;
  const args = event.params;
  if (contract) {
    const keys = ['action', 'channel', 'accountId', 'target', 'threadId', 'media'];
    if (contract.caption !== '') keys.push('message');
    if (contract.presentation !== null) keys.push('presentation');
    if (p.scriptSha256 !== contract.scriptSha256 || event.toolName !== 'message'
        || !exactKeys(args, keys) || args.action !== 'send'
        || args.channel !== contract.channel || args.accountId !== contract.account
        || args.target !== contract.target || args.threadId !== contract.topic
        || args.media !== contract.path
        || (contract.caption !== '' && args.message !== contract.caption)
        || (contract.presentation !== null && !exactValue(args.presentation, contract.presentation))) return null;
    return p;
  }
  const target = normalizeCronDestination(args?.channel, args?.target, args?.threadId);
  const presentation = args?.presentation;
  const block = presentation?.blocks?.[0];
  const button = block?.buttons?.[0];
  if (!exactKeys(args, ['action', 'channel', 'accountId', 'target', 'threadId', 'media', 'presentation'])
      || !exactKeys(presentation, ['blocks']) || !exactKeys(block, ['type', 'buttons'])
      || !exactKeys(button, ['label', 'value'])
      || event.toolName !== 'message' || args?.action !== 'send' || args.accountId !== 'default'
      || !target || target.channel !== 'telegram' || target.conv !== '-1003709395725' || target.threadId !== '1'
      || args.media !== STRATEGY_MEDIA || args.message != null || args.caption != null || args.replyTo != null || args.reply_to != null
      || args.presentation?.blocks?.length !== 1 || args.presentation.blocks[0].type !== 'buttons'
      || args.presentation.blocks[0].buttons?.length !== 1 || button?.value !== 'days_left'
      || !/^100K run \| -?\d+d$/.test(button?.label ?? '')) return null;
  return p;
}

function exactValue(value, expected) {
  if (value === expected) return true;
  if (Array.isArray(expected)) return Array.isArray(value) && value.length === expected.length
    && expected.every((item, index) => exactValue(value[index], item));
  if (expected != null && typeof expected === 'object') return exactKeys(value, Object.keys(expected))
    && Object.keys(expected).every(key => exactValue(value[key], expected[key]));
  return false;
}

// Validate the same byte description that is placed in the receipt. Never hash
// one read and then authorize a different read of a replaceable asset.
export function validateCronScriptPayload(proof, payload) {
  if (!proof || !payload) return null;
  if (proof.jobId === STRATEGY_JOB) return payload;
  const contract = getRocstarsStaticCronContract(proof.jobId);
  return contract && proof.scriptSha256 === contract.scriptSha256
    && payload.mediaIdentities?.length === 1
    && payload.mediaIdentities[0].sha256 === contract.sha256 ? payload : null;
}

export function requiresCronScriptPreflight(proof) {
  if (proof?.kind !== 'cron-manual-v1' || proof.scheduled !== true || proof.agentId !== 'main') return false;
  if (proof.sourceSessionKey === STRATEGY_SESSION) return true;
  const match = /^agent:main:cron:([a-f0-9-]+):trigger$/.exec(proof.sourceSessionKey ?? '');
  return Boolean(match && getRocstarsStaticCronContract(match[1]));
}
