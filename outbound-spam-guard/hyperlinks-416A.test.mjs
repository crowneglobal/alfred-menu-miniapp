// #416A: every link Alfred sends is a word and a mentioned ticket carries its link; the rule comes from the coding
// bridge's live copy, so without it the guard sends the text unchanged. Run: node --test hyperlinks-416A.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { hyperlinkOutbound, loadHyperlinks } from "./rules.js";

const MSG = "https://t.me/c/4383395852/3268/6182";
const live = join(process.env.HOME || "", "AlfredCode/Alfred-System", "live", "alfred-coding-bridge", "hyperlinks.mjs");

test("416A: a bare Telegram link in a reply becomes a word; labeled links stay", async () => {
  const mod = await loadHyperlinks();
  if (!existsSync(live) || !mod) { assert.equal(hyperlinkOutbound(`See ${MSG}`), `See ${MSG}`, "no bridge copy: text unchanged"); return; }
  assert.equal(hyperlinkOutbound(`Fio asked in ${MSG} to remove the dot.`), `Fio asked in [this message](${MSG}) to remove the dot.`);
  assert.equal(hyperlinkOutbound(`See here: ${MSG}`), `See [here](${MSG})`);
  for (const keep of [`[Fio: remove the dot](${MSG}) asked`, `<a href="${MSG}">Fio</a>`, "Price is $560,000", `Done.\n<footer>#C3 Fix <a href="${MSG}">B</a>ridge</footer>`]) assert.equal(hyperlinkOutbound(keep), keep);
});
