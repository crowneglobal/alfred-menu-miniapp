// Banking Web 796–800 (DRO 2026-11-05): the loose-post guard cancels an unquoted group post and re-sends the same
// text as a swipe-reply; HOOK 4 blocked 26 of 27 such rescues as duplicates and the answers were lost.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hook4DedupKeyContent } from "./index.js";

const body = "Added to the update: tap the wallet code, like J4R, to choose and save another wallet.";
test("the quoted rescue of a cancelled loose post is not a duplicate of it", () => {
  const loose = hook4DedupKeyContent({ dedupContent: body });
  const rescued = hook4DedupKeyContent({ dedupContent: body, replyToId: "796" });
  assert.notEqual(loose, rescued);
});
test("the same body to the same quoted message is still a duplicate; media still counts", () => {
  assert.equal(hook4DedupKeyContent({ dedupContent: body, replyToId: 796 }), hook4DedupKeyContent({ dedupContent: body, replyToId: "796" }));
  assert.notEqual(hook4DedupKeyContent({ dedupContent: body, mediaRefs: ["a.png"] }), hook4DedupKeyContent({ dedupContent: body }));
});
