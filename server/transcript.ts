import { closeSync, fstatSync, openSync, readSync } from "node:fs";

export const DEFAULT_TRANSCRIPT_LIMITS = {
  maxBytes: 8 * 1024 * 1024,
  maxLineBytes: 128 * 1024,
  maxEntries: 100,
  maxChars: 15_000,
} as const;

const MAX_TOOL_ARGUMENT_CHARS = 1_000;
const SEPARATOR = "\n\n";
const OMITTED_MARKER = "[Older transcript context omitted.]";

export interface TranscriptLimits {
  maxBytes?: number;
  maxLineBytes?: number;
  maxEntries?: number;
  maxChars?: number;
}

export interface TranscriptProjection {
  context?: string;
  /** Only set when an assistant entry contains this exact tool-use ID. */
  activeModel?: string;
  /** Informational latest assistant model; not sufficient for same-model skips. */
  observedModel?: string;
  entries: number;
  omitted: boolean;
}

interface TranscriptEntry {
  text: string;
  role: "user" | "assistant" | "tool" | "summary";
}

interface ParsedTranscriptRecord {
  uuid?: string;
  parentUuid?: string;
  isSidechain: boolean;
  hasBoundary: boolean;
  boundarySummary?: string;
  entry?: TranscriptEntry;
  observedModel?: string;
  activeModel?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const stringValue = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const toolUseType = (type: string | undefined): boolean =>
  type === "tool_use" || type === "toolCall" || type === "tool_call" || type === "mcp_tool_use";

const textFromContent = (value: unknown, depth = 0): string => {
  if (depth > 4) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => textFromContent(item, depth + 1))
      .filter(Boolean)
      .join("\n");
  }
  if (!isRecord(value)) return "";

  const type = stringValue(value.type);
  if (type === "text") {
    return stringValue(value.text) ?? "";
  }
  if (type === "tool_result" || type === "toolResult") {
    return textFromContent(value.content, depth + 1);
  }
  return "";
};

const boundaryText = (entry: Record<string, unknown>): string | undefined => {
  const type = stringValue(entry.type)?.toLowerCase();
  const subtype = stringValue(entry.subtype)?.toLowerCase();
  const isBoundary =
    type === "summary" ||
    type === "compaction" ||
    type === "compact_boundary" ||
    type === "reset_boundary" ||
    (type === "system" &&
      ["compact_boundary", "reset_boundary", "clear", "reset"].includes(subtype ?? ""));
  if (!isBoundary) return undefined;

  const message = isRecord(entry.message) ? entry.message : undefined;
  const summary =
    stringValue(entry.summary) ??
    (textFromContent(entry.content).trim() ||
      (message ? textFromContent(message.content) : ""));
  return summary.trim() ? `[Compaction summary]: ${summary.trim()}` : "";
};

const toolUseId = (block: Record<string, unknown>): string | undefined =>
  stringValue(block.id) ?? stringValue(block.tool_use_id) ?? stringValue(block.toolUseId);

const describeToolUse = (block: Record<string, unknown>): string => {
  const name = stringValue(block.name) ?? "unknown";
  const args = block.input ?? block.arguments;
  if (args === undefined) return `[Tool Call: ${name}]`;
  let encoded: string;
  try {
    encoded = JSON.stringify(args);
  } catch {
    encoded = "[arguments unavailable]";
  }
  const clipped = encoded.length > MAX_TOOL_ARGUMENT_CHARS
    ? `${encoded.slice(0, MAX_TOOL_ARGUMENT_CHARS)}…`
    : encoded;
  return `[Tool Call: ${name}(${clipped})]`;
};

const projectEntry = (
  root: Record<string, unknown>,
  currentToolUseId: string | undefined,
): { entry?: TranscriptEntry; observedModel?: string; activeModel?: string } => {
  const message = isRecord(root.message) ? root.message : root;
  const role = stringValue(message.role) ?? stringValue(root.type);
  const content = message.content ?? root.content;
  const blocks = Array.isArray(content) ? content : [content];
  const parts: string[] = [];
  const model = stringValue(message.model) ?? stringValue(root.model);
  let matchedCurrentTool = false;

  if (role === "assistant") {
    for (const block of blocks) {
      if (!isRecord(block)) {
        const text = textFromContent(block);
        if (text) parts.push(text);
        continue;
      }

      const type = stringValue(block.type);
      if (toolUseType(type)) {
        if (currentToolUseId && toolUseId(block) === currentToolUseId) {
          matchedCurrentTool = true;
          continue;
        }
        parts.push(describeToolUse(block));
      } else if (type === "text") {
        const text = stringValue(block.text);
        if (text) parts.push(text);
      }
      // Thinking, signatures, images, and unknown blocks are intentionally omitted.
    }

    const text = parts.join("\n").trim();
    return {
      ...(text ? { entry: { role: "assistant", text: `Executor: ${text}` } } : {}),
      ...(model ? { observedModel: model } : {}),
      ...(matchedCurrentTool && model ? { activeModel: model } : {}),
    };
  }

  if (role === "user") {
    for (const block of blocks) {
      if (isRecord(block) && (block.type === "tool_result" || block.type === "toolResult")) {
        const result = textFromContent(block.content).trim();
        if (result) {
          const name = stringValue(block.name);
          parts.push(`[Tool Result${name ? ` for ${name}` : ""}]: ${result}`);
        }
        continue;
      }
      if (isRecord(block) && toolUseType(stringValue(block.type))) {
        continue;
      }
      const text = textFromContent(block).trim();
      if (text) parts.push(text);
      else if (isRecord(block) && block.type === "image") parts.push("[Image omitted]");
    }
    const text = parts.join("\n").trim();
    return text ? { entry: { role: "user", text: `User: ${text}` } } : {};
  }

  if (role === "tool" || role === "toolResult" || role === "tool_result") {
    const text = textFromContent(content).trim();
    if (text) {
      const name = stringValue(message.name) ?? stringValue(root.name) ?? "unknown";
      return { entry: { role: "tool", text: `[Tool Result for ${name}]: ${text}` } };
    }
  }

  return {};
};

const capEntries = (
  entries: readonly TranscriptEntry[],
  maxChars: number,
  alreadyOmitted: boolean,
): { context?: string; omitted: boolean } => {
  if (maxChars <= 0 || entries.length === 0) {
    return { omitted: alreadyOmitted };
  }

  const selected: string[] = [];
  let used = 0;
  let omitted = alreadyOmitted;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const text = entries[index]!.text;
    const nextSize = used + (selected.length > 0 ? SEPARATOR.length : 0) + text.length;
    const markerLength = omitted || index > 0 ? OMITTED_MARKER.length + SEPARATOR.length : 0;
    if (nextSize + markerLength > maxChars) {
      omitted = true;
      if (selected.length === 0) {
        const prefix = `${OMITTED_MARKER}${SEPARATOR}`;
        const available = Math.max(0, maxChars - prefix.length);
        const clipped = text.slice(0, available);
        return {
          context: clipped ? `${prefix}${clipped}`.slice(0, maxChars) : OMITTED_MARKER.slice(0, maxChars),
          omitted: true,
        };
      }
      break;
    }
    selected.unshift(text);
    used = nextSize;
  }

  const marker = omitted ? `${OMITTED_MARKER}${SEPARATOR}` : "";
  const context = `${marker}${selected.join(SEPARATOR)}`.slice(0, maxChars);
  return { ...(context ? { context } : {}), omitted };
};

export function parseTranscriptContent(
  text: string,
  currentToolUseId?: string,
  limits: TranscriptLimits = {},
  tailTruncated = false,
): TranscriptProjection {
  const maxLineBytes = limits.maxLineBytes ?? DEFAULT_TRANSCRIPT_LIMITS.maxLineBytes;
  const maxEntries = limits.maxEntries ?? DEFAULT_TRANSCRIPT_LIMITS.maxEntries;
  const maxChars = limits.maxChars ?? DEFAULT_TRANSCRIPT_LIMITS.maxChars;
  const records: ParsedTranscriptRecord[] = [];
  let omitted = tailTruncated;
  let latestBoundaryIndex = -1;

  for (const rawLine of text.split(/\r?\n/u)) {
    if (!rawLine.trim()) continue;
    if (Buffer.byteLength(rawLine, "utf8") > maxLineBytes) {
      omitted = true;
      continue;
    }

    let value: unknown;
    try {
      value = JSON.parse(rawLine);
    } catch {
      omitted = true;
      continue;
    }
    if (!isRecord(value)) continue;

    if (value.isSidechain === true || value.isMeta === true) continue;
    const uuid = stringValue(value.uuid);
    const parentUuid = stringValue(value.parentUuid) ?? stringValue(value.parent_uuid);
    const boundary = boundaryText(value);
    if (boundary !== undefined) {
      latestBoundaryIndex = records.length;
      omitted = false;
      records.push({
        ...(uuid ? { uuid } : {}),
        ...(parentUuid ? { parentUuid } : {}),
        isSidechain: value.isSidechain === true,
        hasBoundary: true,
        ...(boundary ? { boundarySummary: boundary } : {}),
      });
      continue;
    }

    const projected = projectEntry(value, currentToolUseId);
    records.push({
      ...(uuid ? { uuid } : {}),
      ...(parentUuid ? { parentUuid } : {}),
      isSidechain: value.isSidechain === true || value.isMeta === true,
      hasBoundary: false,
      ...(projected.entry ? { entry: projected.entry } : {}),
      ...(projected.observedModel ? { observedModel: projected.observedModel } : {}),
      ...(projected.activeModel ? { activeModel: projected.activeModel } : {}),
    });
  }

  const segment = records.slice(Math.max(0, latestBoundaryIndex));
  const boundaryRecord = latestBoundaryIndex >= 0 ? records[latestBoundaryIndex] : undefined;
  const candidates = segment.filter((record) => !record.isSidechain && !record.hasBoundary);
  const hasParentLinks = candidates.some((record) => Boolean(record.uuid && record.parentUuid));
  let branch: ParsedTranscriptRecord[];

  if (hasParentLinks) {
    const indexed = new Map<string, ParsedTranscriptRecord>();
    for (const record of candidates) {
      if (record.uuid) indexed.set(record.uuid, record);
    }
    let cursor = [...candidates].reverse().find((record) => record.uuid);
    const reversed: ParsedTranscriptRecord[] = [];
    const seen = new Set<string>();
    while (cursor?.uuid && !seen.has(cursor.uuid)) {
      seen.add(cursor.uuid);
      reversed.push(cursor);
      if (!cursor.parentUuid) break;
      const parent = indexed.get(cursor.parentUuid);
      if (!parent) {
        omitted = true;
        break;
      }
      cursor = parent;
    }
    branch = reversed.reverse();
    if (candidates.some((record) => !record.uuid && record.entry)) omitted = true;
  } else {
    branch = candidates;
  }

  const entries: TranscriptEntry[] = [];
  if (boundaryRecord?.boundarySummary) {
    entries.push({ role: "summary", text: boundaryRecord.boundarySummary });
  }
  entries.push(...branch.flatMap((record) => record.entry ? [record.entry] : []));

  let observedModel: string | undefined;
  let activeModel: string | undefined;
  for (const record of branch) {
    if (record.observedModel) observedModel = record.observedModel;
    if (record.activeModel) activeModel = record.activeModel;
  }

  if (entries.length > maxEntries) {
    entries.splice(0, entries.length - maxEntries);
    omitted = true;
  }
  const capped = capEntries(entries, maxChars, omitted);
  return {
    ...(capped.context ? { context: capped.context } : {}),
    ...(activeModel ? { activeModel } : {}),
    ...(observedModel ? { observedModel } : {}),
    entries: entries.length,
    omitted: capped.omitted,
  };
}

export function readTranscriptFile(
  transcriptPath: string,
  currentToolUseId?: string,
  limits: TranscriptLimits = {},
): TranscriptProjection | undefined {
  const maxBytes = limits.maxBytes ?? DEFAULT_TRANSCRIPT_LIMITS.maxBytes;
  if (!transcriptPath || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    return undefined;
  }

  let descriptor: number | undefined;
  try {
    descriptor = openSync(transcriptPath, "r");
    const stats = fstatSync(descriptor);
    if (!stats.isFile()) return undefined;

    const bytesToRead = Math.min(stats.size, maxBytes);
    const start = stats.size - bytesToRead;
    const buffer = Buffer.alloc(bytesToRead);
    let totalRead = 0;
    while (totalRead < bytesToRead) {
      const count = readSync(descriptor, buffer, totalRead, bytesToRead - totalRead, start + totalRead);
      if (count <= 0) break;
      totalRead += count;
    }

    let text = buffer.subarray(0, totalRead).toString("utf8");
    const tailTruncated = start > 0;
    if (tailTruncated) {
      const firstNewline = text.indexOf("\n");
      text = firstNewline === -1 ? "" : text.slice(firstNewline + 1);
    }

    return parseTranscriptContent(text, currentToolUseId, limits, tailTruncated);
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}
