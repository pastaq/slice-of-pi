// child rpc stdout handling, the line buffer that feeds handleRpcLine and the cap that bounds it
// a child answers get_messages with its whole conversation on one rpc line, so a realistic answer is
// far larger than the old 64k cap, which silently dropped the partial before its newline arrived and
// left the job running forever with no answer and no close
// run with node --experimental-strip-types test/childrpc.test.mjs
import assert from "node:assert/strict";
import { feedRpcBuffer, RPC_LINE_CAP } from "../extension/index.ts";

// collect every complete line the buffer hands over
function collect() {
  const lines = [];
  return { lines, onLine: (s) => lines.push(s) };
}

// a realistic get_messages answer is one jsonl line holding the whole conversation, well over the old cap
const bigRecord = JSON.stringify({
  type: "response",
  command: "get_messages",
  id: "gm1",
  success: true,
  data: { messages: [{ role: "assistant", content: [{ type: "text", text: "x".repeat(200_000) }] }] },
});
assert.ok(bigRecord.length > 135_000, "the fixture is larger than the cap that used to drop it");
assert.ok(RPC_LINE_CAP > bigRecord.length, "the cap leaves room for a whole-conversation answer");

// the line arrives split across pipe reads of the old cap size, it must still be delivered whole
{
  const wire = `${bigRecord}\n`;
  const { lines, onLine } = collect();
  let buf = "";
  for (let i = 0; i < wire.length; i += 65_536) {
    buf = feedRpcBuffer(buf, wire.slice(i, i + 65_536), RPC_LINE_CAP, onLine);
  }
  assert.deepEqual(lines, [bigRecord], "a large answer split across reads is delivered exactly once, whole");
  assert.equal(buf, "", "nothing is left buffered after a complete line");
}

// a complete line is handed over as it arrives and the buffer empties
{
  const { lines, onLine } = collect();
  const buf = feedRpcBuffer("", '{"type":"agent_settled"}\n', RPC_LINE_CAP, onLine);
  assert.deepEqual(lines, ['{"type":"agent_settled"}']);
  assert.equal(buf, "");
}

// a partial line stays buffered and is not delivered
{
  const { lines, onLine } = collect();
  const buf = feedRpcBuffer("", '{"type":"response","dat', RPC_LINE_CAP, onLine);
  assert.deepEqual(lines, [], "a partial line is not delivered");
  assert.equal(buf, '{"type":"response","dat');
}

// several complete lines in one chunk are each delivered, the trailing partial stays
{
  const { lines, onLine } = collect();
  const buf = feedRpcBuffer("", "a\nb\npartial", RPC_LINE_CAP, onLine);
  assert.deepEqual(lines, ["a", "b"]);
  assert.equal(buf, "partial");
}

// a partial line past the cap is dropped so a stream that never ends cannot grow the buffer
{
  const { lines, onLine } = collect();
  const buf = feedRpcBuffer("", "x".repeat(500), 100, onLine);
  assert.deepEqual(lines, []);
  assert.equal(buf, "", "the over-cap partial is dropped");
}

console.log("childrpc: ok");