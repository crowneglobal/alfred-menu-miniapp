// One-shot: migrate window-store keys to the canonical (topic-infix-stripped) form so
// post-boot hydration lines up with the new threadKey/ownerConvKey normalizer. Mirrors
// normalizeConv: `:topic:<n>` is dropped; the topic is carried by threadId, never in conv.
// Collision (an infix key and its already-canonical twin both present) keeps the freshest t.
import { readFileSync, writeFileSync } from "fs";

// threadKey form  telegram:<conv>:topic:<n>:<thread>  -> telegram:<conv>:<thread>
// ownerConvKey    telegram:<conv>:topic:<n>           -> telegram:<conv>
const canon = (k) => k.replace(/:topic:\d+(?=:[^:]*$)/, "").replace(/:topic:\d+$/, "");

for (const file of ["addressed.json", "inbound-state.json", "owner-addressed.json"]) {
  const src = JSON.parse(readFileSync(file, "utf-8"));
  const out = {};
  let changed = 0, merged = 0;
  for (const [k, v] of Object.entries(src)) {
    const nk = canon(k);
    if (nk !== k) changed++;
    if (nk in out) {
      merged++;
      const prev = out[nk];
      out[nk] = (v?.t ?? 0) >= (prev?.t ?? 0) ? v : prev; // keep freshest
    } else {
      out[nk] = v;
    }
  }
  writeFileSync(file, JSON.stringify(out), "utf-8");
  console.log(`${file}: ${Object.keys(src).length} -> ${Object.keys(out).length} keys, rewritten=${changed}, merged=${merged}`);
}
