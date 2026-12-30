// sidecar parsing, and the rule that tells an adopted child its turn is already over
// a session reloaded after a child finished has no pipe to read, so the transcript on disk is the only record,
// and reading it wrong would end a child that is still working, which is worse than missing one
// run with node --experimental-strip-types test/transcript.test.mjs
import assert from "node:assert/strict";
import {
  createJournal,
  endedTurn,
  journalApply,
  journalSteer,
  keepPinned,
  panelHeight,
  parseTranscript,
  rosterWidth,
  tailText,
  viewLines,
  wrapText,
} from "../extension/transcript.ts";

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

// viewLines returns typed lines for the theme paint, tests read the text back out
const viewText = (entries, expanded, width) => viewLines(entries, expanded, width).map((l) => l.text);

// the live journal streams a running child into the view the way a mini pi session does
const j = createJournal();
journalApply(j, { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "thinking hard" } });
journalApply(j, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "half" } });
journalApply(j, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: " an answer" } });
const streamed = viewText(j.messages, false, 80).join("\n");
assert.match(streamed, /thinking hard/, "thinking shows while it streams");
assert.match(streamed, /half an answer/, "deltas accumulate without overwriting");
journalApply(j, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "half an answer" }] } });
assert.equal(j.messages.length, 1, "the authoritative message replaces the streamed one, no turn shows twice");
assert.match(viewText(j.messages, false, 80).join("\n"), /half an answer/, "the final text replaces the streamed partial");

// a tool call streams its arguments and pairs with its result by call id
const t = createJournal();
journalSteer(t, "count the files");
journalApply(t, { type: "message_update", assistantMessageEvent: { type: "toolcall_start", id: "c1", toolName: "bash" } });
journalApply(t, { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta: '{"command":"ls' } });
journalApply(t, {
  type: "message_end",
  message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls -1" } }] },
});
journalApply(t, { type: "message_end", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "three files" }], durationMs: 5 } });
const folded = viewText(t.messages, false, 80).join("\n");
assert.match(folded, /count the files/, "steering enters history at once, the way pi shows it");
assert.match(folded, /three files/, "a collapsed call still previews its result, the way pi does");
assert.ok(!folded.includes("more lines"), "a short result needs no expand hint");
const shown = viewText(t.messages, true, 80).join("\n");
assert.match(shown, /"command": "ls -1"/, "expansion shows the full arguments");
assert.match(shown, /three files/, "expansion shows the result paired by call id");

// a long result previews ten lines and says how many more there are, which is pi's rule
const many = createJournal();
journalApply(many, { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "c9", toolName: "read" } });
journalApply(many, { type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "c9", name: "read", arguments: {} }] } });
journalApply(many, {
  type: "message_end",
  message: { role: "toolResult", toolCallId: "c9", toolName: "read", content: [{ type: "text", text: Array.from({ length: 13 }, (_, i) => `line ${i}`).join("\n") }] },
});
const preview = viewLines(many.messages, false, 80, false).map((l) => l.text);
assert.equal(preview.filter((l) => l.startsWith("  line ")).length, 10, "ten result lines preview when collapsed");
assert.ok(preview.some((l) => l.includes("(3 more lines, Enter to expand)")), "the hint says how much more there is");
assert.ok(viewLines(many.messages, false, 80, false).some((l) => l.kind === "pad" && l.tint === "ok"), "a tinted box gets a blank tinted row");
const open = createJournal();
journalApply(open, { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "c8", toolName: "bash" } });
journalApply(open, { type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "c8", name: "bash", arguments: {} }] } });
assert.ok(viewLines(open.messages, false, 80, true).some((l) => l.tint === "pending"), "an open call tints pending while the child runs");
assert.ok(!viewLines(open.messages, false, 80, false).some((l) => l.tint === "pending"), "a closed child does not leave a call looking pending");

// the child records our steering later, and the copy is folded away rather than duplicated
journalApply(t, { type: "message_end", message: { role: "user", content: [{ type: "text", text: "count the files" }] } });
assert.equal(viewText(t.messages, false, 80).join("\n").split("count the files").length - 1, 1, "the echoed steering is not recorded twice");
journalApply(t, { type: "message_end", message: { role: "user", content: [{ type: "text", text: "and now count twice" }] } });
assert.match(viewText(t.messages, false, 80).join("\n"), /count twice/, "a genuinely new prompt still enters history");

// thinking visibility follows the human's own setting, one label per run, and the expand key opens it
const hidden = createJournal();
journalApply(hidden, { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "first run" } });
journalApply(hidden, { type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "first run" }] } });
journalApply(hidden, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "an answer" }] } });
journalApply(hidden, { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "second run" } });
journalApply(hidden, { type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "second run" }] } });
const hiddenLines = viewLines(hidden.messages, false, 80, false, true);
assert.equal(hiddenLines.filter((l) => l.kind === "thinkingLabel").length, 2, "each hidden run behind the answer shows one label");
assert.ok(!hiddenLines.some((l) => l.text.includes("first run")), "hidden thinking keeps the text out of the pane");
assert.ok(viewLines(hidden.messages, true, 80, false, true).some((l) => l.text.includes("second run")), "the expand key opens hidden thinking");
assert.ok(viewLines(hidden.messages, false, 80, false, false).some((l) => l.text.includes("first run")), "visible thinking streams in full");

// scroll pinning, scrolled-up review holds still while new lines land, and following resumes at the bottom
assert.equal(keepPinned(true, 0, 7), 0, "following ignores growth and stays at the last line");
assert.equal(keepPinned(false, 3, 7), 10, "scrolled up, the same content stays pinned as lines grow");
assert.equal(keepPinned(false, 3, 0), 3, "nothing new arrives, nothing moves");
assert.equal(keepPinned(false, 3, -2), 3, "a shrink is left to scrollWindow clamping rather than a jump");

// parallel tool calls stream interleaved, and a delta carries only its content index, so each call keeps its own arguments
const par = createJournal();
journalApply(par, { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "a", toolName: "bash" } });
journalApply(par, { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 2, id: "b", toolName: "read" } });
journalApply(par, { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 2, delta: "{\"path\":\"x\"}" } });
journalApply(par, { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "{\"command\":\"ls\"}" } });
const both = viewLines(par.messages, true, 80).map((l) => l.text);
assert.ok(both.some((l) => l.includes('"command":"ls"')) && !both.some((l) => l.includes("path") && l.includes("command")), "one call's arguments never splice onto another");

// a genuine repeat of the same steering words stays in history, only our own echo folds away
const rep = createJournal();
journalSteer(rep, "run it again");
journalSteer(rep, "run it again");
assert.equal(viewLines(rep.messages, false, 80).filter((l) => l.kind === "user").length, 2, "two steers are two rows");
journalApply(rep, { type: "message_end", message: { role: "user", content: [{ type: "text", text: "run it again" }] } });
assert.equal(viewLines(rep.messages, false, 80).filter((l) => l.kind === "user").length, 2, "the child recording one of them folds one echo and keeps the other");

// the pane wraps to its width so a long line never escapes the box
assert.deepEqual(wrapText("one two three four", 9), ["one two", "three", "four"]);
assert.deepEqual(wrapText("a".repeat(16), 10), ["a".repeat(10), "a".repeat(6)], "a word longer than the width is hard split");
assert.deepEqual(wrapText("one\n\nthree", 10), ["one", "", "three"], "newlines and blank lines survive the wrap");

console.log("all assertions passed (sidecar parsing, ended turn detection, viewer sizing, live journal, expansion, wrap)");
process.exit(0);
