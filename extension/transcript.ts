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

export function scrollWindow(lines: string[], viewH: number, scrollY: number): { body: string[]; pos: string; scrollY: number } {
  const maxScroll = Math.max(0, lines.length - viewH);
  const y = Math.min(Math.max(0, scrollY), maxScroll);
  const start = Math.max(0, lines.length - viewH - y);
  const body = lines.slice(start, start + viewH);
  const pos = maxScroll > 0 ? ` ${start + 1}-${start + body.length}/${lines.length}` : "";
  return { body, pos, scrollY: y };
}