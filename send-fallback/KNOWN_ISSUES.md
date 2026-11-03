# send-fallback — Known Issues

## TICKET SF-1: transcript-unresolved skip is a silent-Alfred path
- **Status:** OPEN (logged 2026-07-07, deferred by Sami — do NOT fix in the spam-gate pass)
- **Where:** index.js `agent_end` handler, the guard at lines 289-294:
  `if (!txResolved && recordedSourceSends === 0) { logLine({event:"skip", reason:"transcript-unresolved (cannot confirm no-send)"}); return; }`
- **Symptom:** On a genuine zero-send Case-A turn, if `resolveTranscript()` cannot locate this turn's CLI transcript (`txResolved=false`), send-fallback skips the relay to avoid a possible double-post. Result: a real reply is dropped and never reaches the chat (silent-Alfred).
- **Trigger / race:** `resolveTranscript()` scans `~/.claude/projects/<slug>/*.jsonl` and matches the newest file whose last prompt contains the chatId (+ topic). It fails when the current turn's prompt hasn't flushed to disk yet, or right after a context compaction spawns a fresh transcript file that doesn't yet contain the matching prompt.
- **Observed:** 2026-07-07T13:25:38Z — Test B plain-text turn skipped with this reason (`txFile:null`, `txResolved:false`), immediately after a context compaction. Earlier same-session turns (12:25, 12:38Z) resolved fine and relayed. Roughly intermittent.
- **Impact:** Not a spam bug, but it is exactly the failure mode the anti-spam work must not reintroduce. It can silently swallow legit replies.
- **Candidate fix (deferred):** resolve the transcript by the gateway sessionId/runId rather than by prompt-substring + mtime, or retry the scan with a short backoff before giving up, or fall back to the message_sent-count signal when the transcript is unresolvable.
