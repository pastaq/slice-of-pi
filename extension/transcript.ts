// slice-of-pi, sidecar transcript parsing and view body lines for the children view
// a child's session sidecar is JSONL, one entry per line, and the view shows tool calls, tool results, thinking and text as each finishes
// system entries and the session header stay out of the view

export type TranscriptEntry = Record<string, unknown>;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max - 1) + "\u2026" : one;
}

export function parseTranscript(text: string): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry: unknown = JSON.parse(line);
      if (isObj(entry)) entries.push(entry);
    } catch {
      // a partial last line or a foreign line is skipped, the rest of the transcript still renders
    }
  }
  return entries;
}

function blocksOf(content: unknown): Record<string, unknown>[] {
  if (!Array.isArray(content)) return [];
  return content.filter((b): b is Record<string, unknown> => isObj(b));
}

function textOfBlocks(blocks: Record<string, unknown>[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type !== "text") continue;
    const t = str(b.text);
    if (t !== undefined) parts.push(t);
  }
  return parts.join("\n");
}

function jsonOf(v: unknown): string {
  if (v === undefined) return "";
  try {
    return JSON.stringify(v);
  } catch {
    return "";
  }
}

function resultLine(m: Record<string, unknown>): string {
  const parts = [str(m.toolName) ?? "?", `${typeof m.durationMs === "number" ? m.durationMs : 0}ms`];
  if (m.isError === true) parts.push("error");
  const text = clip(textOfBlocks(blocksOf(m.content)), 150);
  if (text) parts.push(text);
  return `\u21b3 ${parts.join(" \u00b7 ")}`;
}

export function transcriptLines(entries: TranscriptEntry[]): string[] {
  const lines: string[] = [];
  for (const entry of entries) {
    if (entry.type !== "message" || !isObj(entry.message)) continue;
    const m = entry.message;
    if (m.role === "toolResult") {
      lines.push(resultLine(m));
      continue;
    }
    if (m.role !== "assistant") continue;
    for (const b of blocksOf(m.content)) {
      if (b.type === "toolCall") lines.push(`\u25b8 tool  ${str(b.name) ?? "?"}  ${clip(jsonOf(b.arguments), 110)}`);
      else if (b.type === "thinking") {
        const t = str(b.thinking);
        if (t !== undefined) lines.push(`\u25b8 thinking  ${clip(t, 150)}`);
      } else if (b.type === "text") {
        const t = str(b.text);
        if (t !== undefined) lines.push(`\u25b8 text  ${clip(t, 150)}`);
      }
    }
  }
  return lines;
}

// live duration for the widget progress rows, second precision while a child runs
export function durOf(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

// the most recent tool a child called, from its sidecar, undefined before the first call
export function lastToolName(transcript: string | undefined): string | undefined {
  if (transcript === undefined) return undefined;
  let name: string | undefined;
  for (const entry of parseTranscript(transcript)) {
    if (entry.type !== "message") continue;
    const m = entry.message;
    if (!isObj(m) || m.role !== "assistant") continue;
    for (const b of blocksOf(m.content)) {
      if (b.type !== "toolCall") continue;
      const n = str(b.name);
      if (n !== undefined) name = n;
    }
  }
  return name;
}

// a child's turn is over when its last message is an assistant answer with a stop reason and no call left open,
// a live child ends its last entry on a tool call or a tool result, so this distinguishes done from still working
export function endedTurn(entries: TranscriptEntry[]): { text: string; endedAt?: number } | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "message" || !isObj(entry.message)) continue;
    const m = entry.message;
    if (m.role !== "assistant" || typeof m.stopReason !== "string") return undefined;
    const blocks = blocksOf(m.content);
    if (blocks.some((b) => b.type === "toolCall")) return undefined;
    const at = Date.parse(str(entry.timestamp) ?? "");
    return { text: textOfBlocks(blocks), endedAt: Number.isFinite(at) ? at : undefined };
  }
  return undefined;
}

export function childBodyLines(out: string, err: string, transcript: string | undefined): string[] {
  if (transcript !== undefined) {
    const lines = transcriptLines(parseTranscript(transcript));
    if (lines.length > 0) return lines;
    return ["no activity yet, entries appear as each step finishes"];
  }
  if (out.trim()) return out.split("\n");
  if (err.trim()) return err.split("\n");
  return ["no output yet, the child writes its answer when it finishes"];
}

// the live journal is built in the sidecar's entry shape, so one renderer covers a running child and its history

export type Journal = {
  messages: TranscriptEntry[];
  open?: Record<string, unknown>[];
  openAt?: number;
};

export type RpcEvent = {
  type?: string;
  assistantMessageEvent?: unknown;
  message?: unknown;
};

export function createJournal(): Journal {
  return { messages: [] };
}

// a child running all day would otherwise grow the journal without bound, shortcut 400 entries covers any lane that runs today
const JOURNAL_KEEP = 400;

function evStr(ev: Record<string, unknown>, key: string): string {
  return typeof ev[key] === "string" ? (ev[key] as string) : "";
}

export function journalSteer(j: Journal, text: string): void {
  // the echo is marked so only our own copy folds away once the child records the same words
  j.messages.push({
    type: "message",
    timestamp: new Date().toISOString(),
    echo: text,
    message: { role: "user", content: [{ type: "text", text }] },
  });
  prune(j);
}

function prune(j: Journal): void {
  if (j.messages.length <= JOURNAL_KEEP) return;
  const drop = j.messages.length - JOURNAL_KEEP;
  j.messages.splice(0, drop);
  if (j.openAt !== undefined) j.openAt -= drop;
}

export function journalApply(j: Journal, rec: RpcEvent): void {
  if (rec.type === "message_update" && isObj(rec.assistantMessageEvent)) {
    const ev = rec.assistantMessageEvent;
    // the open message is the last entry while it streams, so a delta after another landed message opens a new one
    if (j.open === undefined || j.openAt !== j.messages.length - 1) {
      j.open = [];
      j.openAt = j.messages.length;
      j.messages.push({ type: "message", message: { role: "assistant", content: j.open } });
    }
    const blocks = j.open;
    // blocks are addressed by contentIndex because a delta carries no call id, so parallel calls cannot splice into each other
    const index = typeof ev.contentIndex === "number" && ev.contentIndex >= 0 ? ev.contentIndex : undefined;
    const kind = str(ev.type) ?? "";
    // a stream that skipped its start event still lands, so an odd event loses nothing
    const blank = (family: string): Record<string, unknown> =>
      family === "text"
        ? { type: "text", text: "" }
        : family === "thinking"
          ? { type: "thinking", thinking: "" }
          : { type: "toolCall", name: "?", arguments: "" };
    const slot = (family: string): Record<string, unknown> => {
      if (index === undefined) {
        // no index in the event, so an event of a new family opens a block rather than clobbering the last one
        const last = blocks[blocks.length - 1];
        if (isObj(last) && str(last.type) === family) return last;
        blocks.push(blank(family));
        return blocks[blocks.length - 1];
      }
      const b = blocks[index];
      if (isObj(b) && str(b.type) === family) return b;
      blocks[index] = blank(family);
      return blocks[index];
    };
    if (kind.startsWith("text")) {
      const b = slot("text");
      if (kind === "text_delta") b.text = (str(b.text) ?? "") + evStr(ev, "delta");
      else if (kind === "text_end") b.text = evStr(ev, "content") || (str(b.text) ?? "");
    } else if (kind.startsWith("thinking")) {
      const b = slot("thinking");
      if (kind === "thinking_delta") b.thinking = (str(b.thinking) ?? "") + evStr(ev, "delta");
      else if (kind === "thinking_end") b.thinking = evStr(ev, "content") || (str(b.thinking) ?? "");
    } else if (kind.startsWith("toolcall")) {
      const b = slot("toolCall");
      if (kind === "toolcall_start") {
        b.id = str(ev.id);
        b.name = str(ev.toolName) ?? "?";
      } else if (kind === "toolcall_delta") b.arguments = (str(b.arguments) ?? "") + evStr(ev, "delta");
      else {
        const tc = isObj(ev.toolCall) ? ev.toolCall : {};
        b.name = str(tc.name) ?? str(b.name) ?? "?";
        b.arguments = tc.arguments;
        b.id = str(tc.id) ?? str(b.id);
      }
    }
    return;
  }
  if (rec.type === "message_end") prune(j);
  if (rec.type !== "message_end" || !isObj(rec.message)) return;
  const m = rec.message;
  const role = str(m.role);
  if (role === "assistant") {
    // the authoritative message replaces the streamed one, so the view never shows a turn twice
    if (j.open !== undefined && j.openAt === j.messages.length - 1) j.messages[j.messages.length - 1] = { type: "message", message: m };
    else j.messages.push({ type: "message", message: m });
    j.open = undefined;
    j.openAt = undefined;
    return;
  }
  if (role === "toolResult") {
    j.messages.push({ type: "message", message: m });
    return;
  }
  if (role === "user") {
    // only the echo we wrote at send time folds away, so a genuine repeat of the same words stays in history
    const at = j.messages.findIndex((e) => str(e.echo) === textOfBlocks(blocksOf(m.content)));
    if (at >= 0) {
      j.messages.splice(at, 1);
      if (j.openAt !== undefined) j.openAt -= 1;
    }
    j.messages.push({ type: "message", message: m });
  }
}

// word wrap for the pane, a word longer than the width is hard split so no line escapes the box
export function wrapText(text: string, width: number): string[] {
  const w = Math.max(8, width);
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (line !== "" && line.length + 1 + word.length > w) {
        out.push(line);
        line = word;
      } else {
        line = line === "" ? word : `${line} ${word}`;
      }
      while (line.length > w) {
        out.push(line.slice(0, w));
        line = line.slice(w);
      }
    }
    out.push(line);
  }
  return out;
}

// the mini session view lays out entries the way a pi window lays out its own transcript.
// user messages are blocks, thinking is full italic text, and tool results sit in background tinted boxes.
// lines carry a kind so the view paints them with the same theme tokens pi's own components use.
export type ViewTint = "user" | "ok" | "err" | "pending";

// pi shows ten result lines before it says how many more there are
const TOOL_PREVIEW_LINES = 10;

export type ViewLine = {
  kind: "gap" | "pad" | "user" | "text" | "thinking" | "thinkingLabel" | "tool" | "toolArgs" | "resultBody" | "hint";
  text: string;
  args?: string;
  tint?: ViewTint;
};

export function viewLines(
  entries: TranscriptEntry[],
  expanded: boolean,
  width: number,
  running = true,
  hideThinking = false,
): ViewLine[] {
  const w = Math.max(20, width);
  const results = new Map<string, Record<string, unknown>>();
  const byName = new Map<string, Record<string, unknown>[]>();
  for (const e of entries) {
    if (e.type !== "message" || !isObj(e.message)) continue;
    const m = e.message;
    if (str(m.role) !== "toolResult") continue;
    const id = str(m.toolCallId);
    if (id !== undefined) results.set(id, m);
    else {
      const name = str(m.toolName) ?? "?";
      const list = byName.get(name) ?? [];
      list.push(m);
      byName.set(name, list);
    }
  }
  const take = (id: string | undefined, name: string): Record<string, unknown> | undefined => {
    const hit = id === undefined ? undefined : results.get(id);
    if (hit !== undefined) results.delete(id!);
    return hit ?? byName.get(name)?.shift();
  };
  const lines: ViewLine[] = [];
  // pi leaves a blank row between blocks and pads a tinted box with a blank tinted row above and below it.
  // that padding is what makes a transcript read rather than jam, so the view copies both.
  const gap = (): void => {
    if (lines.length > 0) lines.push({ kind: "gap", text: "" });
  };
  const pad = (tint?: ViewTint): void => {
    lines.push({ kind: "pad", text: "", tint });
  };
  const pushWrap = (kind: ViewLine["kind"], prefix: string, text: string, tint?: ViewTint): void => {
    for (const l of wrapText(text, Math.max(8, w - prefix.length))) lines.push({ kind, text: `${prefix}${l}`, tint });
  };
  for (const e of entries) {
    if (e.type !== "message" || !isObj(e.message)) continue;
    const m = e.message;
    const role = str(m.role);
    if (role === "user") {
      const t = textOfBlocks(blocksOf(m.content));
      if (t === "") continue;
      gap();
      pad("user");
      pushWrap("user", " ", t, "user");
      pad("user");
      continue;
    }
    if (role !== "assistant") continue;
    for (const b of blocksOf(m.content)) {
      const kind = str(b.type);
      if (kind === "text") {
        const t = str(b.text) ?? "";
        if (t === "") continue;
        gap();
        pushWrap("text", " ", t);
      } else if (kind === "thinking") {
        // thinking streams in real time and never overwrites itself. hidden follows pi's own setting, one
        // label per run of thinking blocks, and the expand key opens the full text like pi's ctrl+o does.
        const t = str(b.thinking) ?? "";
        if (t === "") continue;
        if (hideThinking && !expanded) {
          // one label per run of thinking blocks, the way pi hides a run behind a single line
          if (lines[lines.length - 1]?.kind === "thinkingLabel") continue;
          gap();
          lines.push({ kind: "thinkingLabel", text: "Thinking..." });
          continue;
        }
        gap();
        pushWrap("thinking", " ", t);
      } else if (kind === "toolCall") {
        const name = str(b.name) ?? "?";
        let argsText = "";
        if (typeof b.arguments === "string") argsText = b.arguments;
        else if (b.arguments !== undefined) {
          try {
            argsText = JSON.stringify(b.arguments, null, 2);
          } catch {
            argsText = jsonOf(b.arguments);
          }
        }
        const result = take(str(b.id), name);
        // the whole call is one tinted block, the way pi boxes a tool run, pending until its result lands
        const tint: ViewTint =
          result === undefined ? (running ? "pending" : "ok") : result.isError === true ? "err" : "ok";
        const out = textOfBlocks(blocksOf(result?.content));
        gap();
        pad(tint);
        lines.push({
          kind: "tool",
          text: `\u2699 ${name}`,
          args: expanded ? undefined : clip(argsText, Math.max(8, w - name.length - 5)),
          tint,
        });
        if (expanded) {
          if (argsText !== "") pushWrap("toolArgs", "  ", argsText, tint);
          if (out !== "") pushWrap("resultBody", "  ", out, tint);
        } else {
          // pi previews ten result lines even when collapsed and says how much more there is
          const rows = out === "" ? [] : out.split("\n");
          for (const r of rows.slice(0, TOOL_PREVIEW_LINES)) lines.push({ kind: "resultBody", text: `  ${r}`, tint });
          if (rows.length > TOOL_PREVIEW_LINES)
            lines.push({ kind: "hint", text: `  ... (${rows.length - TOOL_PREVIEW_LINES} more lines, Enter to expand)`, tint });
        }
        pad(tint);
      }
    }
  }
  return lines;
}

// the children view clamps its height and roster width to the terminal, so a small window still reads
// the panel is a box, so it stays inside the 85% pi gives an overlay and keeps enough rows to read
export function panelHeight(rows: number): number {
  return Math.max(14, Math.min(40, Math.floor(rows * 0.85)));
}

export function rosterWidth(cols: number): number {
  return Math.max(24, Math.min(40, Math.floor(cols * 0.3)));
}

// a running child streams far more than the pane can hold, so only the byte tail is read and a partial first line is dropped
export function tailText(raw: string, bytes: number): string {
  if (raw.length <= bytes) return raw;
  const tail = raw.slice(raw.length - bytes);
  const nl = tail.indexOf("\n");
  return nl < 0 ? tail : tail.slice(nl + 1);
}

// pin the reviewed content while scrolled away from the bottom, so incoming lines do not slide it out of view.
// a scroll back down to the last line lets the caller resume following.
export function keepPinned(follow: boolean, viewTop: number, grew: number): number {
  if (follow || grew <= 0) return viewTop;
  return viewTop + grew;
}

export function scrollWindow(lines: string[], viewH: number, scrollY: number): { body: string[]; pos: string; scrollY: number } {
  const maxScroll = Math.max(0, lines.length - viewH);
  const y = Math.min(Math.max(0, scrollY), maxScroll);
  const start = Math.max(0, lines.length - viewH - y);
  const body = lines.slice(start, start + viewH);
  const pos = maxScroll > 0 ? ` ${start + 1}-${start + body.length}/${lines.length}` : "";
  return { body, pos, scrollY: y };
}