# POST-RELOAD VERIFY (Sami msg 2591) — run after gateway boot

Context: canonical-key fix. threadKey/ownerConvKey now strip `:topic:<n>` (normalizeConv).
Window stores migrated to canonical keys (backups `*.bak-migrate-20260728-1934`).
Gateway restarted to load rules.js. This is the ordered report Sami asked for.

Target topic: telegram group -1003547617051, threadId 81. Sami msg to reply to = 2591.
Sami (@hintxorg) id 6499856968. Guard log: ~/AlfredCode/Alfred-System/extensions/outbound-spam-guard/guard-log.jsonl
Gateway log: /tmp/openclaw/openclaw-<today>.log

## Steps (in Sami's order)
1) Reply to msg 2591 in topic 81 via message(action=send) (target defaults to this group; set replyTo=2591).
   Content = short: fix live + migrated stores + hasMatch:true row + boot health + 12-plugin line.
2) Paste the decide_key guard-log row for THAT reply delivery:
   grep '"event":"decide_key"' guard-log.jsonl | tail, find lookupKey "telegram:-1003547617051:81" hasMatch:true.
   Also expect my send reason = "solicited" (if <15min of a fresh addr) OR "allowlisted_under_cap"/"standing_allowlist_under_cap" (allowlistThreadKeys has telegram:-1003547617051:81). Either delivers.
3) Confirm gateway healthy + plugin count from boot:
   grep 'http server listening' /tmp/openclaw/openclaw-<today>.log | tail -1   -> "12 plugins: ... outbound-spam-guard ..."
   grep '"event":"boot_hydrate"' guard-log.jsonl | tail -1   -> addressedKeys/inboundStateKeys counts (proves hydration ran on new code).

## PASS = decide_key hasMatch:true on canonical key telegram:-1003547617051:81 for my reply.
## FAIL = hasMatch still false -> STOP. Report to Sami. NO second attempt without his go (his explicit instruction).

## THEN (record only, no action): paste prod git log -10 (crowneglobal/Alfred, ssh office@104.155.173.140 /home/office/projects/telegram_bot), one line per commit.
## THEN: proposals only (no changes) for rate_cap + rapidfire exemptions, each with a guard-log row.

## PRE-RELOAD BLOCKER FOUND (2026-07-29 ~01:39Z) — reload alone will NOT deliver topic sends

Attempted heads-up to topic 81 was SUPPRESSED. guard-log shows TWO gates, not one:
- before_tool_call decide -> ALLOW reason "standing_allowlist_under_cap", lookupKey telegram:-1003547617051:81 (passes explicit p.threadId=81, so canonical key is right here).
- message_sending (index.js HOOK 4) -> re-runs decide() and BLOCKS: event announce_gate_block, reason unsolicited_not_addressed, conv "-1003547617051:topic:81".

Root cause (deeper than the normalizeConv/threadKey fix):
- index.js:363  const { conv } = parseTarget(...)  -> DISCARDS threadId.
- index.js:382  decide({ channel, conv, threadId: undefined, ... })  -> topic not passed.
- rules.js:316  parseTarget strips :topic:\d+$ from conv and returns NO threadId  -> the topic is DESTROYED on the send path.
Net: message_sending canonical key is structurally telegram:-1003547617051: (topic-less).
Store (migrated) and allowlist are BOTH telegram:-1003547617051:81 (topic-ful). They cannot match by construction.
isAllowlisted (rules.js:934) candidates = [key, conv, conv:thread, channel:conv] = [telegram:-1003547617051:, -1003547617051, -1003547617051:, telegram:-1003547617051] -> none equals ...:81 -> MISS.
announceGateShadowMode=false -> ENFORCE -> real cancel (index.js:389).
=> After reload the topic-81 reply is STILL blocked. This IS the "hasMatch still false after reload -> STOP" case, provable pre-restart. No restart burned yet (restart drops webhook inbound + orphans the turn).

FIX (needs Sami's go, index.js HOOK 4 one site):
  const raw = event?.to || ctx?.conversationId || "";
  const { conv } = parseTarget(raw);
  const m = /:topic:(\d+)/i.exec(raw);
  const threadId = m ? m[1] : undefined;
  const d = decide({ channel, conv, threadId, content, probe: shadow });
Then canonical key = telegram:-1003547617051:81 -> matches migrated store + allowlist -> allow via allowlisted_under_cap. before_tool_call path already works because it passes explicit p.threadId; only HOOK 4 lost it.
Alt (coarser, config-only): add conv-level allowlist telegram:-1003547617051 (allows ALL topics in the group).

## UPDATE 2026-07-29 ~02:52Z — full ordered report staged, blocked AGAIN (live repro)
Attempted the complete Sami-#2591 ordered report to topic 81 (replyTo 2591). SUPPRESSED.
guard-log row 2026-07-29T02:52:30.913Z: announce_gate_block, unsolicited_not_addressed, conv "-1003547617051" (TOPIC-LESS — I passed threadId:81 explicitly, HOOK 4 still stripped it). This is the index.js:363/382 discard, reproduced live = the proof.
Report content is READY (reload-held finding + row + fix-needs-go + boot health + prod git log-10 + rate_cap/rapidfire proposals). Did NOT bypass (HARD rule). Holding.
Delivers the moment either: (a) Sami sends a fresh @-address in topic 81 (opens solicited_owner_addressed), or (b) the index.js HOOK 4 fix lands (needs Sami's go).
Prod git log-10 captured this session: d18df3bb #896, 2e8d0d06 #895, 5b27eb54 #894, cb29136f #892, ee4df38a, acab5ace, 2fcd7b58, 2eb3f3a8, 0116331a #891, 1cc48efb #893.
