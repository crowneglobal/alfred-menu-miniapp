import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCodingHandoff } from './instruction-handoff.mjs';

const requirements = quote => `<source_requirements>${JSON.stringify([{source: 'Telegram 962', quote, checks: ['The requested code is implemented and tested.']}])}</source_requirements>`;
const event = (model, quote = 'Implement the shared Bank and Tasks tray format.') => ({
  toolName: 'sessions_spawn',
  params: { model, task: `Implement and test this code change.\n${requirements(quote)}` },
});

test('coding handoffs default away from Fable unless the owner named it', () => {
  assert.match(checkCodingHandoff(event('anthropic/claude-fable-5'))?.blockReason ?? '', /Retry this same sessions_spawn with model openai\/gpt-6\.1-sol/);
  assert.equal(checkCodingHandoff(event('openai/gpt-6.1-sol')), undefined);
});

test('an explicit owner Fable choice remains allowed', () => {
  assert.equal(checkCodingHandoff(event('anthropic/claude-fable-5', 'Use Fable to implement the shared trays.')), undefined);
});
