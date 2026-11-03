// #309A: owners can't read Telegram message/topic/group IDs. Prose IDs are dropped; links keep theirs.
// Run: node --test bare-telegram-ids-309A.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { stripBareTelegramIds as s } from "./rules.js";

test("309A: the exact replies DRO objected to lose their IDs", () => {
  assert.equal(s("Message 6182 wasn't Alfred ignoring Fiorella."), "That message wasn't Alfred ignoring Fiorella.");
  assert.equal(s("sent again at 5:27pm as message 6189, so this recurs."), "sent again at 5:27pm as that message, so this recurs.");
  assert.equal(s("I'll find message 6182 in group -1004383395852, topic 3268, and trace it"), "I'll find that message in that group, that topic, and trace it");
  assert.equal(s("DRO msgs 1053-1056"), "DRO those messages");
  assert.equal(s("the message 6182 was an error"), "the message was an error");
});

test("309A: links, footers, money, phones and small counts are untouched", () => {
  for (const keep of [
    'See <a href="https://t.me/c/4383395852/3268/6182">Fio: remove the dot</a>',
    "[Fio](https://t.me/c/4383395852/3268/6182) asked",
    '<footer><a href="https://t.me/c/4342097833/952/977">#309</a> Fix silence</footer>',
    "Price is $560,000 for 600m2, 5 habs",
    "Call +506 8866 4708 now",
    "message 3 of 5",
    "`openclaw message send --to -1004383395852`",
  ]) assert.equal(s(keep), keep);
});
