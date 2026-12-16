import type { A11yNode } from "../../../types/private/snapshot.js";

/** One space per level: depth stays readable for parsers at half the character cost. */
const INDENT_UNIT = " ";
/**
 * Node text beyond this is prompt noise for planning calls. Extraction raises it,
 * because for extraction the text is the payload rather than context. Public
 * `page.snapshot()` keeps text verbatim (Infinity).
 */
export const PLANNING_MAX_NAME_CHARS = 200;
/** Extraction still answers with page text, so it only drops pathological blobs. */
export const EXTRACT_MAX_NAME_CHARS = 4000;

export function formatTreeLine(
  node: A11yNode,
  level = 0,
  maxNameChars = Number.POSITIVE_INFINITY,
): string {
  const indent = INDENT_UNIT.repeat(level);
  // A label without an encoded ID is not addressable; prefix it so it cannot be
  // mistaken for one of the short numeric IDs the model is asked to copy.
  const labelId = node.encodedId ?? `#${node.nodeId}`;
  const stateFlags = formatStateFlags(node);
  const label = `[${labelId}] ${node.role}${
    node.name ? `: ${cleanText(node.name, maxNameChars)}` : ""
  }${stateFlags}`;
  const kids = formatChildren(node.children, level + 1, maxNameChars);
  return kids ? `${indent}${label}\n${kids}` : `${indent}${label}`;
}

/**
 * Only subtrees with no element IDs anywhere collapse: an ID means the node is
 * actionable, and identical-looking actable nodes must stay individually listed.
 * The retained copy drops its internal node IDs, which no longer identify anything.
 */
function formatChildren(
  children: A11yNode[] | undefined,
  level: number,
  maxNameChars: number,
): string {
  if (!children?.length) return "";
  const rendered = children.map((child) => formatTreeLine(child, level, maxNameChars));

  const lines: string[] = [];
  for (let index = 0; index < rendered.length; ) {
    const child = children[index]!;
    let count = 1;
    if (!subtreeHasEncodedId(child)) {
      const key = withoutNodeIds(rendered[index]!);
      while (
        index + count < rendered.length &&
        !subtreeHasEncodedId(children[index + count]!) &&
        withoutNodeIds(rendered[index + count]!) === key
      ) {
        count++;
      }
    }
    lines.push(
      count > 1 ? `${withoutNodeIds(rendered[index]!)} (x${count})` : rendered[index]!,
    );
    index += count;
  }
  return lines.join("\n");
}

function subtreeHasEncodedId(node: A11yNode): boolean {
  if (node.encodedId) return true;
  return (node.children ?? []).some(subtreeHasEncodedId);
}

export function withoutNodeIds(rendered: string): string {
  return rendered.replace(/^(\s*)\[[^\]]+] /gm, "$1");
}

/**
 * Renumbers bracketed element IDs to 1, 2, 3 in document order, so the model copies a
 * short token instead of `0-18372`. Returns a lookup back to the encoded IDs that
 * xpath maps and locators are keyed by. Only the prompt sees short IDs.
 */
export function shortenTreeIds(tree: string): {
  tree: string;
  encodedById: Map<string, string>;
} {
  const encodedById = new Map<string, string>();
  const shortByEncoded = new Map<string, string>();
  const shortened = tree.replace(/\[([^\]\s]+)]/g, (match, encoded: string) => {
    if (!/^\d+-\d+$/.test(encoded)) return match;
    let short = shortByEncoded.get(encoded);
    if (short === undefined) {
      short = String(shortByEncoded.size + 1);
      shortByEncoded.set(encoded, short);
      encodedById.set(short, encoded);
    }
    return `[${short}]`;
  });
  return { tree: shortened, encodedById };
}

function formatStateFlags(node: A11yNode): string {
  let flags = "";
  if (node.selected) flags += " [selected]";
  if (node.checked) flags += " [checked]";
  return flags;
}

export function injectSubtrees(rootOutline: string, idToTree: Map<string, string>): string {
  type Frame = { lines: string[]; i: number };
  const out: string[] = [];
  const visited = new Set<string>();
  const stack: Frame[] = [{ lines: rootOutline.split("\n"), i: 0 }];

  while (stack.length) {
    const top = stack[stack.length - 1];
    if (top.i >= top.lines.length) {
      stack.pop();
      continue;
    }

    const raw = top.lines[top.i++];
    out.push(raw);

    const indent = raw.match(/^(\s*)/)?.[1] ?? "";
    const content = raw.slice(indent.length);

    const m = content.match(/^\[([^\]]+)]/);
    if (!m) continue;

    const encId = m[1]!;
    const childOutline = idToTree.get(encId);
    if (!childOutline || visited.has(encId)) continue;

    visited.add(encId);

    const fullyInjectedChild = injectSubtrees(childOutline, idToTree);
    out.push(indentBlock(fullyInjectedChild.trimEnd(), indent + INDENT_UNIT));
  }

  return out.join("\n");
}

export function indentBlock(block: string, indent: string): string {
  if (!block) return "";
  return block
    .split("\n")
    .map((line) => (line.length ? indent + line : indent + line))
    .join("\n");
}

export function diffCombinedTrees(prevTree: string, nextTree: string): string {
  const prevSet = new Set(
    (prevTree || "")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0),
  );

  const nextLines = (nextTree || "").split("\n");
  const added: string[] = [];
  for (const line of nextLines) {
    const core = line.trim();
    if (!core) continue;
    if (!prevSet.has(core)) added.push(line);
  }

  if (added.length === 0) return "";

  let minIndent = Infinity;
  for (const l of added) {
    if (!l.trim()) continue;
    const m = l.match(/^\s*/);
    const indentLen = m ? m[0]!.length : 0;
    if (indentLen < minIndent) minIndent = indentLen;
  }
  if (!isFinite(minIndent)) minIndent = 0;

  const out = added.map((l) => (l.length >= minIndent ? l.slice(minIndent) : l));
  return out.join("\n");
}

export function cleanText(input: string, maxChars = Number.POSITIVE_INFINITY): string {
  const PUA_START = 0xe000;
  const PUA_END = 0xf8ff;
  const NBSP = new Set<number>([0x00a0, 0x202f, 0x2007, 0xfeff]);

  let out = "";
  let prevSpace = false;
  for (let i = 0; i < input.length; i++) {
    // ponytail: stop scanning once past the cap; the tail is dropped anyway.
    if (out.length > maxChars) break;
    const code = input.charCodeAt(i);
    if (code >= PUA_START && code <= PUA_END) continue;
    if (NBSP.has(code)) {
      if (!prevSpace) {
        out += " ";
        prevSpace = true;
      }
      continue;
    }
    out += input[i];
    prevSpace = input[i] === " ";
  }
  const trimmed = out.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const cut = trimmed.slice(0, maxChars - 1);
  // Do not split a surrogate pair.
  return `${/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}

export function normaliseSpaces(s: string): string {
  let out = "";
  let inWs = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    const isWs = /\s/.test(ch);
    if (isWs) {
      if (!inWs) {
        out += " ";
        inWs = true;
      }
    } else {
      out += ch;
      inWs = false;
    }
  }
  return out;
}
