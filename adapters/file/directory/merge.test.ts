import { describe, expect, test } from "bun:test";
import {
  computeLineSimilarity,
  diffLines,
  mergeThreeWay,
  splitLinesPreservingEndings,
} from "./merge.ts";
import { mergeDocumentState } from "./index.ts";

function applyEditsToLines(baseLines: string[], edits: ReturnType<typeof diffLines>): string[] {
  const out: string[] = [];
  let cursor = 0;
  for (const e of edits) {
    for (let i = cursor; i < e.baseStart; i++) out.push(baseLines[i]!);
    for (const line of e.replacement) out.push(line);
    cursor = e.baseEnd;
  }
  for (let i = cursor; i < baseLines.length; i++) out.push(baseLines[i]!);
  return out;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("splitLinesPreservingEndings & diffLines", () => {
  test("preserves LF, CRLF, missing trailing newline, and empty text exactly", () => {
    const samples = [
      "",
      "single",
      "single\n",
      "a\nb\nc\n",
      "a\r\nb\r\nc",
      "\n\n\n",
      "中文第一行\n🚀 emoji\r\nlast",
    ];
    for (const sample of samples) {
      expect(splitLinesPreservingEndings(sample).join("")).toBe(sample);
    }
  });

  test("diffLines accurately transforms base into target across tricky edge cases", () => {
    const pairs: Array<[string, string]> = [
      ["", "a\nb\n"],
      ["a\nb\n", ""],
      ["a\n", "b\n"],
      ["a\n", "x\ny\nz\nw\n"],
      ["w\nx\ny\nz\n", "a\n"],
      ["a\nx\n", "x\nb\n"],
      ["a\nb\nc\nd\n", "a\nc\nb\nd\n"],
      ["1\n2\n3\n4\n5\n", "0\n2\n3a\n3b\n5\n6\n"],
    ];
    for (const [base, target] of pairs) {
      const bLines = splitLinesPreservingEndings(base);
      const tLines = splitLinesPreservingEndings(target);
      const edits = diffLines(bLines, tLines);
      expect(applyEditsToLines(bLines, edits).join("")).toBe(target);
    }
  });
});

describe("mergeThreeWay", () => {
  test("fast paths: identical sides and single-sided edits", () => {
    expect(mergeThreeWay("a\nb\n", "a\nb\n", "a\nb\n")).toBe("a\nb\n");
    expect(mergeThreeWay("a\nb\n", "A\nb\n", "a\nb\n")).toBe("A\nb\n");
    expect(mergeThreeWay("a\nb\n", "a\nb\n", "a\nB\n")).toBe("a\nB\n");
    expect(mergeThreeWay("a\nb\n", "X\nY\n", "X\nY\n")).toBe("X\nY\n");
  });

  test("merges non-overlapping edits separated by unchanged lines", () => {
    const base = "# Title\n\nSection 1\n\nSection 2\n\nSection 3\n";
    const left = "# Title\n\nSection 1 (left)\n\nSection 2\n\nSection 3\n";
    const right = "# Title\n\nSection 1\n\nSection 2\n\nSection 3 (right)\n";
    const expected = "# Title\n\nSection 1 (left)\n\nSection 2\n\nSection 3 (right)\n";

    expect(mergeThreeWay(base, left, right)).toBe(expected);
    expect(mergeThreeWay(base, right, left)).toBe(expected);
  });

  test("merges insertions at top and bottom of document", () => {
    const base = "line1\nline2\n";
    const left = "header\nline1\nline2\n";
    const right = "line1\nline2\nfooter\n";
    expect(mergeThreeWay(base, left, right)).toBe("header\nline1\nline2\nfooter\n");
    expect(mergeThreeWay(base, right, left)).toBe("header\nline1\nline2\nfooter\n");
  });

  test("merges insertions separated by a single unchanged line", () => {
    const base = "anchor\n";
    const left = "before\nanchor\n";
    const right = "anchor\nafter\n";
    expect(mergeThreeWay(base, left, right)).toBe("before\nanchor\nafter\n");
    expect(mergeThreeWay(base, right, left)).toBe("before\nanchor\nafter\n");
  });

  test("converges when both sides make identical overlapping or partial edits plus disjoint edits", () => {
    const base = "a\nb\nc\nd\ne\n";
    const left = "A\nb\nc\nD\ne\n";
    const right = "A\nb\nc\nd\nE\n";
    // Line 0 edited identically to A, line 3 edited by left, line 4 edited by right -> adjacent 3 & 4 conflict!
    expect(mergeThreeWay(base, left, right)).toBeNull();

    // Separated by unchanged line 3:
    const base2 = "a\nb\nc\nd\ne\nf\n";
    const left2 = "A\nb\nC\nd\ne\nf\n";
    const right2 = "A\nb\nc\nd\nE\nf\n";
    expect(mergeThreeWay(base2, left2, right2)).toBe("A\nb\nC\nd\nE\nf\n");
    expect(mergeThreeWay(base2, right2, left2)).toBe("A\nb\nC\nd\nE\nf\n");
  });

  test("converges on identical concurrent insertions at the same position", () => {
    const base = "a\nb\n";
    const left = "a\nX\nb\n";
    const right = "a\nX\nb\n";
    expect(mergeThreeWay(base, left, right)).toBe("a\nX\nb\n");
  });

  test("converges on identical concurrent deletions", () => {
    const base = "a\nb\nc\nd\n";
    const left = "a\nc\nd\n";
    const right = "a\nc\nD\n";
    expect(mergeThreeWay(base, left, right)).toBe("a\nc\nD\n");
  });

  test("returns null on same-line conflicting edits", () => {
    const base = "a\nb\nc\n";
    const left = "a\nLEFT\nc\n";
    const right = "a\nRIGHT\nc\n";
    expect(mergeThreeWay(base, left, right)).toBeNull();
    expect(mergeThreeWay(base, right, left)).toBeNull();
  });

  test("returns null on touching adjacent-line edits without unchanged separator", () => {
    const base = "a\nb\n";
    const left = "A\nb\n";
    const right = "a\nB\n";
    expect(mergeThreeWay(base, left, right)).toBeNull();
    expect(mergeThreeWay(base, right, left)).toBeNull();
  });

  test("returns null on divergent insertions at the exact same point (including empty base)", () => {
    expect(mergeThreeWay("a\nb\n", "a\nL\nb\n", "a\nR\nb\n")).toBeNull();
    expect(mergeThreeWay("", "left\n", "right\n")).toBeNull();
  });

  test("returns null on delete vs adjacent edit", () => {
    const base = "a\nb\nc\n";
    const left = "b\nc\n";
    const right = "a\nB\nc\n";
    expect(mergeThreeWay(base, left, right)).toBeNull();
    expect(mergeThreeWay(base, right, left)).toBeNull();
  });

  test("preserves CRLF line endings and detects trailing newline conflict", () => {
    const base = "one\r\ntwo\r\nthree\r\n";
    const left = "ONE\r\ntwo\r\nthree\r\n";
    const right = "one\r\ntwo\r\nTHREE\r\n";
    expect(mergeThreeWay(base, left, right)).toBe("ONE\r\ntwo\r\nTHREE\r\n");

    // Removing trailing newline touches appending a new line
    expect(mergeThreeWay("a\n", "a", "a\nb\n")).toBeNull();
  });

  test("handles CJK, emoji, Markdown tables and fenced code blocks cleanly", () => {
    const base = [
      "# 项目笔记",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "| 列1 | 列2 |",
      "| --- | --- |",
      "| 甲 | 乙 |",
      "",
      "结尾段落 🎉",
      "",
    ].join("\n");

    const left = base.replace("const x = 1;", "const x = 42;");
    const right = base.replace("结尾段落 🎉", "结尾段落已更新 🚀");
    const merged = mergeThreeWay(base, left, right);
    expect(merged).not.toBeNull();
    expect(merged).toContain("const x = 42;");
    expect(merged).toContain("结尾段落已更新 🚀");
    expect(merged).toBe(mergeThreeWay(base, right, left));
  });

  test("property test (seeded): strict symmetry, idempotence, and diff round-trip across 300 random cases", () => {
    const rand = mulberry32(20261231);
    const vocab = ["alpha", "beta", "gamma", "delta", "epsilon", "中文", "🚀", "line"];

    const randomDoc = (len: number): string[] => {
      const lines: string[] = [];
      for (let i = 0; i < len; i++) {
        lines.push(`${vocab[Math.floor(rand() * vocab.length)]}-${Math.floor(rand() * 12)}\n`);
      }
      return lines;
    };

    const mutate = (lines: string[]): string[] => {
      const out = [...lines];
      const ops = Math.floor(rand() * 5);
      for (let o = 0; o < ops; o++) {
        const kind = rand();
        if (kind < 0.33 && out.length > 0) {
          const idx = Math.floor(rand() * out.length);
          out[idx] = `mod-${Math.floor(rand() * 20)}\n`;
        } else if (kind < 0.66) {
          const idx = Math.floor(rand() * (out.length + 1));
          out.splice(idx, 0, `ins-${Math.floor(rand() * 20)}\n`);
        } else if (out.length > 0) {
          const idx = Math.floor(rand() * out.length);
          out.splice(idx, 1);
        }
      }
      return out;
    };

    for (let trial = 0; trial < 300; trial++) {
      const baseLines = randomDoc(Math.floor(rand() * 18));
      const leftLines = mutate(baseLines);
      const rightLines = mutate(baseLines);

      const base = baseLines.join("");
      const left = leftLines.join("");
      const right = rightLines.join("");

      // Diff round-trip invariant
      expect(applyEditsToLines(baseLines, diffLines(baseLines, leftLines)).join("")).toBe(left);
      expect(applyEditsToLines(baseLines, diffLines(baseLines, rightLines)).join("")).toBe(right);

      // Idempotence
      expect(mergeThreeWay(base, base, left)).toBe(left);
      expect(mergeThreeWay(base, left, base)).toBe(left);
      expect(mergeThreeWay(base, left, left)).toBe(left);

      // Strict symmetry
      const lr = mergeThreeWay(base, left, right);
      const rl = mergeThreeWay(base, right, left);
      expect(lr).toBe(rl);
    }
  });

  test("handles large 2000-line document merges quickly and deterministically", () => {
    const baseLines = Array.from({ length: 2000 }, (_, i) => `Line ${i}: content block\n`);
    const leftLines = [...baseLines];
    const rightLines = [...baseLines];
    leftLines[10] = "Line 10: edited by left\n";
    leftLines[500] = "Line 500: edited by left\n";
    rightLines[1200] = "Line 1200: edited by right\n";
    rightLines[1990] = "Line 1990: edited by right\n";

    const merged = mergeThreeWay(baseLines.join(""), leftLines.join(""), rightLines.join(""));
    expect(merged).not.toBeNull();
    expect(merged).toContain("Line 10: edited by left\n");
    expect(merged).toContain("Line 500: edited by left\n");
    expect(merged).toContain("Line 1200: edited by right\n");
    expect(merged).toContain("Line 1990: edited by right\n");
    expect(merged).toBe(mergeThreeWay(baseLines.join(""), rightLines.join(""), leftLines.join("")));
  });

  test("computeLineSimilarity returns 1 for identical, 0 for disjoint, intermediate for partial", () => {
    expect(computeLineSimilarity("a\nb\n", "a\nb\n")).toBe(1);
    expect(computeLineSimilarity("a\nb\n", "c\nd\n")).toBe(0);
    const sim = computeLineSimilarity("a\nb\nc\nd\n", "a\nb\nc\nX\n");
    expect(sim).toBeCloseTo(0.75, 5);
  });
});

describe("mergeDocumentState (independent path rename + content merge)", () => {
  test("merges rename on one side with body edit on the other side cleanly", () => {
    const base = { docId: "doc-1", path: "notes/draft.md", content: "# Draft\n\nBody\n" };
    const left = { docId: "doc-1", path: "notes/final.md", content: "# Draft\n\nBody\n" };
    const right = { docId: "doc-1", path: "notes/draft.md", content: "# Draft\n\nBody updated\n" };

    const resLR = mergeDocumentState(base, left, right);
    const resRL = mergeDocumentState(base, right, left);

    expect(resLR).toEqual(resRL);
    expect(resLR.docId).toBe("doc-1");
    expect(resLR.path).toBe("notes/final.md");
    expect(resLR.content).toBe("# Draft\n\nBody updated\n");
    expect(resLR.pathConflict).toBeUndefined();
    expect(resLR.contentConflict).toBeUndefined();
  });

  test("handles concurrent divergent renames and conflicting edits symmetrically", () => {
    const base = { docId: "doc-2", path: "a.md", content: "base\n" };
    const left = { docId: "doc-2", path: "z.md", content: "left\n" };
    const right = { docId: "doc-2", path: "b.md", content: "right\n" };

    const resLR = mergeDocumentState(base, left, right);
    const resRL = mergeDocumentState(base, right, left);

    expect(resLR).toEqual(resRL);
    expect(resLR.path).toBe("b.md");
    expect(resLR.pathConflict).toEqual({ leftPath: "b.md", rightPath: "z.md" });
    expect(resLR.contentConflict).toBeDefined();
    expect(resLR.contentConflict!.leftContent).toBe("left\n");
    expect(resLR.contentConflict!.rightContent).toBe("right\n");
  });
});
