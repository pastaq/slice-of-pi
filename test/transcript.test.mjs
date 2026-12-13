// sidecar parsing, and the rule that tells an adopted child its turn is already over
// a session reloaded after a child finished has no pipe to read, so the transcript on disk is the only record,
// and reading it wrong would end a child that is still working, which is worse than missing one
// run with node --experimental-strip-types test/transcript.test.mjs
import assert from "node:assert/strict";
import { endedTurn, panelHeight, parseTranscript, rosterWidth, tailText } from "../extension/transcript.ts";

const msg = (role, content, stopReason, at) =>
  JSON.stringify({
    type: "message",
    timestamp: at,
    message: stopReason === undefined ? { role, content } : { role, content, stopReason },
  });
const text = (t) => [{ type: "text", text: t }];
const think = (t) => [{ type: "thinking", thinking: t }];
const call = { type: "toolCall", name: "read", arguments: { path: "a" } };
const toolResult = JSON.stringify({ type: "message", message: { role: "toolResult", toolName: "read", content: text("body") } });

const parse = (lines) => endedTurn(parseTranscript(lines.join("\n")));
const ended = (lines) => parse(lines)?.text;

assert.equal(ended([]), undefined, "an empty transcript is not an ended turn");
assert.equal(ended([msg("user", text("the task"))]), undefined, "a child that has only been prompted is still ahead of us");
assert.equal(ended(["not json", "{broken"]), undefined, "a transcript of nothing but unreadable lines ends nothing");
assert.equal(
  ended([msg("user", text("the task")), msg("assistant", [...think("musing"), ...text("the answer")], "stop")]),
  "the answer",
  "an assistant message with a stop reason closes the turn",
);
assert.equal(
  ended([msg("user", text("the task")), msg("assistant", [call], "tool_use")]),
  undefined,
  "a last message holding an open tool call means the child is mid work",
);
assert.equal(ended([msg("assistant", text("first"), "stop"), toolResult]), undefined, "a tool result after the text means more is coming");
assert.equal(
  ended([msg("assistant", [call], "tool_use"), toolResult, msg("assistant", text("done at last"), "stop")]),
  "done at last",
  "the turn after a tool result closes the run",
);
assert.equal(
  ended([msg("assistant", [...think("only thinking")], "stop")]),
  "",
  "a turn that ended without saying anything is still ended, an empty answer is an answer",
);
assert.equal(
  ended([msg("assistant", text("the answer"), "stop"), '{"type":"model_change"', '{"type":"message","mess']),
  "the answer",
  "a torn last line from a crash is skipped, what landed before it still counts",
);
assert.equal(
  ended(['{"type":"session"}', msg("assistant", text("the answer"), "stop")]),
  "the answer",
  "entries that are not messages do not hide the ended turn",
);

assert.equal(parse([msg("assistant", text("the answer"), "stop")]).endedAt, undefined, "a row with no timestamp ends at no time we know");
assert.equal(
  parse([msg("assistant", text("the answer"), "stop", "not a date")]).endedAt,
  undefined,
  "an unreadable timestamp is no end time rather than a bogus one",
);
assert.equal(
  parse([msg("assistant", text("the answer"), "stop", "2026-12-13T00:58:49.851Z")]).endedAt,
  Date.parse("2026-12-13T00:58:49.851Z"),
  "the row timestamp is when the child really closed its turn, not when we noticed",
);

// the two-pane viewer sizes itself from the terminal, so a tiny window still shows a readable inspector
assert.equal(panelHeight(24), 20, "a normal terminal stays inside the height pi gives an overlay");
assert.equal(panelHeight(8), 14, "a tiny terminal keeps the floor rather than a box of two rows");
assert.equal(panelHeight(120), 40, "a huge terminal stops at the ceiling so the pane stays readable");
assert.equal(rosterWidth(80), 24, "a narrow terminal gets the roster floor");
assert.equal(rosterWidth(200), 40, "a wide terminal stops the roster at its ceiling");
assert.equal(rosterWidth(110), 33, "between the bounds the roster takes thirty percent of the width");
assert.equal(tailText("abc", 100), "abc", "a short transcript is handed over untouched");
assert.equal(tailText("first\nsecond\nthird", 8), "third", "the byte tail drops a partial first line");
assert.equal(tailText("aaaabbbbcccc", 4), "cccc", "a tail with no newline left is kept as it is");

console.log("all assertions passed (sidecar parsing, ended turn detection, viewer sizing)");
process.exit(0);
