import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { NoThreeBoard } from "../../components/no-three-board";

const html = renderToStaticMarkup(<NoThreeBoard />);
const spots = [...html.matchAll(/<button[^>]*class="board-spot"[^>]*>/g)].map(([tag]) => tag);

describe("the opening position, as served before any script runs", () => {
  test("every spot is a named button and the grid is one tab stop", () => {
    expect(spots).toHaveLength(64);
    const names = spots.map((tag) => /aria-label="([^"]+)"/.exec(tag)?.[1]);
    expect(new Set(names).size).toBe(64);
    expect(names).toContain("Row 1, column 1");
    expect(spots.filter((tag) => tag.includes('tabindex="0"'))).toHaveLength(1);
    expect(spots.filter((tag) => tag.includes('tabindex="-1"'))).toHaveLength(63);
  });

  test("the eight given points are pressed, locked and say so in words", () => {
    const given = spots.filter((tag) => tag.includes('data-point="given"'));
    expect(given).toHaveLength(8);
    for (const tag of given) {
      expect(tag).toContain('aria-pressed="true"');
      expect(tag).toContain('aria-disabled="true"');
      expect(tag).toMatch(/aria-label="Row \d, column \d, given"/);
    }
    expect(spots.filter((tag) => tag.includes('aria-pressed="false"'))).toHaveLength(56);
  });

  test("it starts with no line crossed and tells the reader what to do", () => {
    expect(html).not.toContain("board-line");
    expect(html).not.toContain("data-clash");
    expect(html).toMatch(/role="status">Place eight more points/);
  });
});
