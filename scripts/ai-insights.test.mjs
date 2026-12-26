import test from "node:test";
import assert from "node:assert/strict";
import { parseInsights } from "../src/lib/ai/insights.ts";

const text = (t) => ({ type: "text", text: t });

test("reads the insights, whatever surrounds them", () => {
  const json = '{"insights":["a","b"]}';
  assert.deepEqual(parseInsights([text(json)]), ["a", "b"]);
  assert.deepEqual(parseInsights([text("```json\n" + json + "\n```")]), ["a", "b"]);
  assert.deepEqual(parseInsights([{ type: "thinking", thinking: "{hm}" }, text(json)]), ["a", "b"]);
});

test("an unusable reply gives null instead of throwing", () => {
  for (const content of [[], [text("")], [text("Sorry.")], [text('{"insights":["cut o')],
    [text('{"insights":["a"], oops}')], [text('{"insights":"a"}')], [text("{}")]]) {
    assert.equal(parseInsights(content), null);
  }
});

test("drops entries that aren't text", () => {
  assert.deepEqual(parseInsights([text('{"insights":["a",null,3," "]}')]), ["a"]);
});
