export interface SnapshotFilterOptions {
  filter?: string;
  maxDepth?: number;
}

export function formatSnapshotTree(tree: string, options: SnapshotFilterOptions = {}): string {
  let lines = tree.split("\n");

  if (options.maxDepth !== undefined) {
    lines = lines.filter((line) => lineDepth(line) <= options.maxDepth!);
  }

  if (options.filter) {
    lines = filterLinesWithAncestors(lines, options.filter);
  }

  return lines.join("\n").trim();
}

function filterLinesWithAncestors(lines: string[], pattern: string): string[] {
  const matcher = createMatcher(pattern);
  return keepLinesWithAncestors(lines, matcher);
}

function keepLinesWithAncestors(lines: string[], shouldKeep: (line: string) => boolean): string[] {
  const keep = new Set<number>();

  for (let index = 0; index < lines.length; index += 1) {
    if (!shouldKeep(lines[index] ?? "")) continue;
    keep.add(index);
    let depth = lineDepth(lines[index] ?? "");
    for (let ancestor = index - 1; ancestor >= 0; ancestor -= 1) {
      const ancestorDepth = lineDepth(lines[ancestor] ?? "");
      if (ancestorDepth < depth) {
        keep.add(ancestor);
        depth = ancestorDepth;
        if (ancestorDepth === 0) break;
      }
    }
  }

  return lines.filter((_, index) => keep.has(index));
}

function createMatcher(pattern: string): (line: string) => boolean {
  const regex = parseRegex(pattern);
  if (regex) {
    return (line) => regex.test(line);
  }

  const needle = pattern.toLowerCase();
  return (line) => line.toLowerCase().includes(needle);
}

function parseRegex(pattern: string): RegExp | null {
  const match = pattern.match(/^\/(.+)\/([a-z]*)$/i);
  if (!match) return null;
  try {
    return new RegExp(match[1] ?? "", match[2] ?? "");
  } catch {
    return null;
  }
}

function lineDepth(line: string): number {
  const match = line.match(/^\s*/);
  // One space of indent per tree level.
  return match?.[0].length ?? 0;
}
