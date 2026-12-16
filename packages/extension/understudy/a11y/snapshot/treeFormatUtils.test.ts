import { describe, expect, it } from "vitest";
import type { A11yNode } from "../../../types/private/snapshot.js";
import {
  cleanText,
  formatTreeLine,
  shortenTreeIds,
  withoutNodeIds,
} from "./treeFormatUtils.js";

const node = (partial: Partial<A11yNode> & { nodeId: string }): A11yNode => ({
  role: "generic",
  ...partial,
});

describe("formatTreeLine", () => {
  it("indents one space per level and caps long names", () => {
    const tree = formatTreeLine(
      node({
        nodeId: "1",
        encodedId: "0-1",
        role: "button",
        name: "x".repeat(500),
        children: [node({ nodeId: "2", encodedId: "0-2", role: "StaticText", name: "inner" })],
      }),
      0,
      20,
    );

    expect(tree.split("\n")[0]).toBe(`[0-1] button: ${"x".repeat(19)}…`);
    expect(tree.split("\n")[1]).toBe(" [0-2] StaticText: inner");
  });

  it("collapses ID-less sibling subtrees but never collapsible targets", () => {
    const noise = () => node({ nodeId: "n", role: "StaticText", name: "filler" });
    const tree = formatTreeLine(
      node({
        nodeId: "1",
        role: "generic",
        children: [noise(), noise(), noise()],
      }),
    );
    expect(tree).toContain("StaticText: filler (x3)");

    // Two identical actable buttons stay separate: each carries its own element ID.
    const actable = formatTreeLine(
      node({
        nodeId: "1",
        role: "generic",
        children: [
          node({ nodeId: "a", encodedId: "0-10", role: "button", name: "Buy" }),
          node({ nodeId: "b", encodedId: "0-11", role: "button", name: "Buy" }),
        ],
      }),
    );
    expect(actable).toContain("[0-10] button: Buy");
    expect(actable).toContain("[0-11] button: Buy");
    expect(actable).not.toContain("(x2)");
  });

  it("marks non-addressable nodes so they cannot be mistaken for element IDs", () => {
    expect(formatTreeLine(node({ nodeId: "42", role: "generic", name: "No id" }))).toBe(
      "[#42] generic: No id",
    );
  });
});

describe("cleanText", () => {
  it("does not split a surrogate pair when truncating", () => {
    // 5 chars then an emoji (2 code units) would land on the cut boundary.
    const text = "abcde\u{1f600}rest";
    const result = cleanText(text, 6);
    expect(result.endsWith("…")).toBe(true);
    expect(result).not.toContain("\uFFFD");
    expect(/[\uD800-\uDBFF]$/.test(result.slice(0, -1))).toBe(false);
  });

  it("leaves text untouched without a cap", () => {
    expect(cleanText("a  b")).toBe("a  b");
  });
});

describe("shortenTreeIds", () => {
  it("renumbers encoded ids in order and maps them back", () => {
    const { tree, encodedById } = shortenTreeIds(
      ["[0-18372] button: A", " [#5] generic", " [1-4] link: B"].join("\n"),
    );

    expect(tree).toBe(["[1] button: A", " [#5] generic", " [2] link: B"].join("\n"));
    expect([...encodedById.entries()]).toStrictEqual([
      ["1", "0-18372"],
      ["2", "1-4"],
    ]);
  });

  it("reuses one short id for a repeated encoded id", () => {
    const { tree, encodedById } = shortenTreeIds("[0-1] a\n[0-1] a");
    expect(tree).toBe("[1] a\n[1] a");
    expect(encodedById.size).toBe(1);
  });
});

describe("withoutNodeIds", () => {
  it("strips labels while keeping indentation", () => {
    expect(withoutNodeIds("  [0-1] generic\n    [#9] generic")).toBe("  generic\n    generic");
  });
});
