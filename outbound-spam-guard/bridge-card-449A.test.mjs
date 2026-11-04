import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeStandaloneCard } from './index.js';
const KEY = Symbol.for('alfred.coding-bridge.standalone-sends');
test('#449A: only a card the bridge listed in flight passes (same chat, topic and first line)', () => {
  const sends = (globalThis[KEY] ??= new Set());
  const card = { chatId: '-1004262501684', threadId: null, text: '🔵 [bug](https://t.me/c/4262501684/81) #B3 Past Week\nbody' };
  assert.equal(bridgeStandaloneCard({ conv: '-1004262501684', threadId: null, content: card.text }), false, 'nothing listed');
  sends.add(card);
  try {
    assert.equal(bridgeStandaloneCard({ conv: '-1004262501684', threadId: undefined, content: '🔵 [bug](https://t.me/c/4262501684/81) #B3 Past Week\nother body' }), true);
    assert.equal(bridgeStandaloneCard({ conv: '-1004262501684', threadId: '1', content: card.text }), true, 'General topic is no topic');
    assert.equal(bridgeStandaloneCard({ conv: '-1009999999999', threadId: null, content: card.text }), false, 'other chat');
    assert.equal(bridgeStandaloneCard({ conv: '-1004262501684', threadId: '7', content: card.text }), false, 'other topic');
    assert.equal(bridgeStandaloneCard({ conv: '-1004262501684', threadId: null, content: 'Unrelated post' }), false, 'other text');
  } finally { sends.delete(card); }
});
