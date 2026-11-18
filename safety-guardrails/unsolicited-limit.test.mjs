import test from "node:test";
import assert from "node:assert/strict";
import { createUnsolicitedLimit, addressesAlfred } from "./unsolicited-limit.mjs";

const CHAT = "-1001357876760", TOPIC = "2874";
const rx = (id, content, extra = {}) => [{ messageId: String(id), content, threadId: TOPIC, ...extra }, { channelId: "telegram", conversationId: `telegram:${CHAT}` }];
const tx = (startedBy, content, extra = {}) => [{ to: `telegram:${CHAT}`, threadId: TOPIC, content, ...extra }, { channelId: "telegram", accountId: "default", ...(startedBy ? { messageId: String(startedBy) } : {}) }];

test("TRX Honda topic 2026-11-18: three lines to someone else draw one Alfred comment, not five", () => {
  let time = 1_000_000;
  const log = [], guard = createUnsolicitedLimit({ log: (e) => log.push(e), now: () => time });
  guard.onReceived(...rx(2881, "Si si. Me acuerdo. Pero ese Mae tenía algo cotizado ?"));
  guard.onReceived(...rx(2882, "Motor de cambios ?"));
  assert.equal(guard.onSending(...tx(2881, "1. Darren, I couldn’t find an earlier quote in this group’s searchable history.")), undefined, "the first comment passes");
  time += 14_000;
  assert.deepEqual(guard.onSending(...tx(2881, "1. Darren, the messages I could retrieve don’t establish whether he already had a price.")), { cancel: true, cancelReason: "unsolicited_limit" }, "the reworded second version is cancelled");
  guard.onReceived(...rx(2883, "Dijiste la computadora"));
  assert.equal(guard.onSending(...tx(2882, "I couldn’t confirm whether my previous reply reached this chat, so I won’t resend it automatically."))?.cancel, true);
  assert.equal(guard.onSending(...tx(2883, "1. Darren, “motor de cambios” means the electric shift motor."))?.cancel, true);
  // The reply-anchor resend carries no starting comment, only the newest owner comment as its reply target.
  assert.equal(guard.onSending(...tx(null, "1. Darren, Miguel named both: the computer and the shift motor.", { replyToId: "2883" }))?.cancel, true);
  assert.equal(log.filter((e) => e.event === "unsolicited_comment_passed").length, 1);
  assert.equal(log.filter((e) => e.event === "unsolicited_limit_cancelled").length, 4);
});

test("the same post passing again (anchor resend, titled copy with footer) is not counted as a second post", () => {
  const guard = createUnsolicitedLimit({ now: () => 5 });
  guard.onReceived(...rx(10, "Is this the pending sale ?"));
  const answer = "It appears to be: the card shows 0.048 BTC received Friday.";
  assert.equal(guard.onSending(...tx(10, answer)), undefined);
  assert.equal(guard.onSending(...tx(null, answer, { replyToId: "10" })), undefined);
  assert.equal(guard.onSending(...tx(10, `KRAKEN US Red Circle\n${answer}\n<footer>#C22 KRAKEN US</footer>`)), undefined);
});

test("naming Alfred, swiping his message or a command reopens the thread; addressed turns are never limited", () => {
  let time = 0;
  const guard = createUnsolicitedLimit({ now: () => time });
  guard.onReceived(...rx(1, "Motor de cambios ?"));
  assert.equal(guard.onSending(...tx(1, "First unsolicited comment here.")), undefined);
  guard.onReceived(...rx(2, "Otra cosa"));
  assert.equal(guard.onSending(...tx(2, "Second unsolicited comment here."))?.cancel, true);
  guard.onReceived(...rx(3, "Alfred what does that mean"));
  for (const text of ["Answer one to the named question.", "A follow-up line for the same named question."]) assert.equal(guard.onSending(...tx(3, text)), undefined);
  guard.onReceived(...rx(4, "Y eso ?"));
  assert.equal(guard.onSending(...tx(4, "One more unsolicited comment is allowed again.")), undefined, "being named reopened the thread");
  guard.onReceived(...rx(5, "ok", { metadata: { replyToSender: "Alfred (you)" } }));
  assert.equal(guard.onSending(...tx(5, "A reply to a swipe on Alfred’s own message.")), undefined);
  guard.onReceived(...rx(6, "cc fix the footer"));
  assert.equal(guard.onSending(...tx(6, "Ticket opened for the footer.")), undefined);
});

test("six quiet hours, another thread, private chats, scheduled posts and unknown starters are left alone", () => {
  let time = 0;
  const guard = createUnsolicitedLimit({ now: () => time });
  guard.onReceived(...rx(1, "uno"));
  assert.equal(guard.onSending(...tx(1, "The one unsolicited comment for now.")), undefined);
  guard.onReceived(...rx(2, "dos"));
  assert.equal(guard.onSending(...tx(2, "A second one is cancelled inside the window."))?.cancel, true);
  time += 6 * 60 * 60 * 1000 + 1;
  guard.onReceived(...rx(3, "tres"));
  assert.equal(guard.onSending(...tx(3, "After six quiet hours one comment passes again.")), undefined);
  guard.onReceived({ messageId: "9", content: "otro tema", threadId: "77" }, { channelId: "telegram", conversationId: `telegram:${CHAT}` });
  assert.equal(guard.onSending({ to: `telegram:${CHAT}`, threadId: "77", content: "Another topic has its own allowance." }, { channelId: "telegram", messageId: "9" }), undefined);
  assert.equal(guard.onSending({ to: "telegram:1078092674", content: "A private chat is never limited." }, { channelId: "telegram", messageId: "3" }), undefined);
  assert.equal(guard.onSending(...tx(null, "Weekly fare check: a scheduled post with no starting comment.")), undefined);
  assert.equal(guard.onSending(...tx(424242, "A post whose starting comment was never seen.")), undefined);
  assert.equal(guard.onSending({ to: `whatsapp:${CHAT}`, content: "x".repeat(30) }, { channelId: "whatsapp", messageId: "2" }), undefined);
});

test("what counts as speaking to Alfred", () => {
  for (const event of [{ content: "Alfred help" }, { content: "Gracias Alfred" }, { content: "@Alfred4bot mira" }, { content: "x", wasMentioned: true }, { content: "x", implicitMentionKinds: ["reply_to_bot"] }, { content: "callback_data:w/mv" }, { content: "Codex fix it" }])
    assert.equal(addressesAlfred(event), true, JSON.stringify(event));
  for (const event of [{ content: "Motor de cambios ?" }, { content: "I just updated \"Alfred\" and the new system is up" }, { content: "Alfred’s answer was wrong" }, { content: "x", implicitMentionKinds: [] }, { content: "x", metadata: { replyToSender: "Message Received" } }])
    assert.equal(addressesAlfred(event), false, JSON.stringify(event));
});

test("12:47pm TRX Honda: answers sent with no reply target are judged by the thread's newest comment; a relayed line in the topic does not reopen it", () => {
  let time = 0;
  const log = [], guard = createUnsolicitedLimit({ log: (e) => log.push(e), now: () => time });
  const session = { channelId: "telegram", sessionKey: `agent:main:telegram:group:${CHAT}:topic:${TOPIC}` };
  guard.onReceived(...rx(2890, "El motor de cambios vino hace poco de una agencia en SJ te acuerdas"));
  guard.onReceived(...rx(2891, "Entonces tiene garantía. Seguro que fallo que presenta ??"));
  // The WhatsApp relay posts Miguel's line into the topic; its reply target is the topic's first message.
  guard.onReceived(...rx(2892, "_📱__ Miguel Rivas <<_", { metadata: { replyToId: TOPIC, replyToSender: "Alfred (you)" } }));
  assert.equal(guard.onSending(...tx(2890, "1. Darren, I found Miguel saying he was installing the shift motor on February 10, 2025.")), undefined);
  time += 35_000;
  for (const text of ["1. Darren, warranty depends on the purchase date and dealer’s terms.", "1. Darren, the motor failure isn’t established by Miguel’s message."])
    assert.equal(guard.onSending({ to: `telegram:${CHAT}`, threadId: TOPIC, content: text }, session)?.cancel, true, text);
  assert.equal(guard.onSending({ to: `telegram:${CHAT}`, threadId: TOPIC, content: "I couldn’t confirm whether my previous reply reached this chat, so I won’t resend it automatically." }, { channelId: "telegram" })?.cancel, true, "the gateway's sessionless notice");
  // A scheduled job posting into the same topic is not judged by the conversation.
  assert.equal(guard.onSending({ to: `telegram:${CHAT}`, threadId: TOPIC, content: "Daily parts sourcing report for the Honda." }, { channelId: "telegram", sessionKey: "agent:main:cron:abc:run:1" }), undefined);
  // Once Alfred is named, his untargeted answers pass for the next ten minutes.
  guard.onReceived(...rx(2896, "Alfred cuanto cuesta el motor"));
  guard.onReceived(...rx(2897, "y la computadora"));
  assert.equal(guard.onSending({ to: `telegram:${CHAT}`, threadId: TOPIC, content: "The shift motor costs about 180 dollars at the dealer." }, session), undefined);
  assert.equal(addressesAlfred({ content: "ok", threadId: "5", metadata: { replyToId: "77", replyToSender: "Alfred (you)" } }), true, "a real swipe on Alfred still counts");
});
