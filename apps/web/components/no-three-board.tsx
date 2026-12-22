"use client";

import Link from "next/link";
import { type KeyboardEvent, useMemo, useRef, useState } from "react";

import { collinear, NO_THREE_8, type Point, pointsByRow } from "@/lib/problem-figures";

/**
 * The no-three-in-line problem, playable at size 8. A reader's own refuted
 * attempt explains the site faster than a paragraph: a wrong arrangement is
 * shown wrong by one line, with no opinion involved.
 *
 * Nothing here is stored, counted or sent anywhere (Rules A4, A10).
 */
const SIZE = 8;
const TARGET = 2 * SIZE;
const SOLUTION = pointsByRow(NO_THREE_8);
/** Alternate rows of the solution, so the opening position can be finished. */
const GIVEN = SOLUTION.filter(([, y]) => y % 2 === 0);
const isGiven = (x: number, y: number): boolean => GIVEN.some(([gx, gy]) => gx === x && gy === y);

/** Every line that holds three or more of the points, as its two outer points. */
function crowdedLines(points: readonly Point[]): (readonly [Point, Point])[] {
  const lines: (readonly [Point, Point])[] = [];
  points.forEach((a, i) => {
    for (const b of points.slice(i + 1)) {
      const on = points.filter((p) => collinear(a, b, p));
      if (on.length > 2 && on[0] === a && on.at(-1) === b) lines.push([a, b]);
    }
  });
  return lines;
}

function describe(points: readonly Point[], lines: number, own: number): string {
  if (lines > 0) {
    return `Three in a line. ${lines === 1 ? "That one line refutes" : `Those ${lines} lines refute`} this arrangement, so move a point.`;
  }
  if (points.length === TARGET) {
    return "Sixteen points and no three in a line. Two in every row is the most that can fit, so this cannot be beaten.";
  }
  if (own === 0) {
    return "Place eight more points so that no three of the sixteen lie on a straight line, at any angle.";
  }
  return `${points.length} of 16 placed, and no three in a line so far.`;
}

export function NoThreeBoard() {
  const [own, setOwn] = useState<readonly Point[]>([]);
  // One tab stop for the grid; arrow keys move within it.
  const [focused, setFocused] = useState<Point>([1, 1]);
  const spots = useRef(new Map<string, HTMLButtonElement>());

  // Row-major order, so the first and last points on a line are its ends.
  const points = useMemo(
    () => [...GIVEN, ...own].sort((a, b) => a[1] - b[1] || a[0] - b[0]),
    [own],
  );
  const lines = useMemo(() => crowdedLines(points), [points]);
  const clashes = (x: number, y: number): boolean =>
    lines.some(([a, b]) => collinear(a, b, [x, y]));

  function toggle(x: number, y: number) {
    setFocused([x, y]);
    if (isGiven(x, y)) return;
    const without = own.filter(([ox, oy]) => ox !== x || oy !== y);
    setOwn(without.length === own.length ? [...own, [x, y]] : without);
  }

  function onKeyDown(event: KeyboardEvent, x: number, y: number) {
    const step = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    }[event.key];
    if (!step) return;
    event.preventDefault();
    const next: Point = [
      Math.min(SIZE - 1, Math.max(0, x + (step[0] ?? 0))),
      Math.min(SIZE - 1, Math.max(0, y + (step[1] ?? 0))),
    ];
    setFocused(next);
    spots.current.get(next.join())?.focus();
  }

  const centre = (at: number): number => at + 0.5;

  return (
    <section className="board" aria-labelledby="board-heading">
      <h2 id="board-heading" className="sr-only">
        Try an open problem: no three in a line
      </h2>
      <div className="board-grid" role="group" aria-label="Eight by eight board. Arrow keys move.">
        <svg viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden="true" focusable="false">
          <path
            className="fig-on-yellow-line"
            strokeWidth="0.018"
            d={Array.from(
              { length: SIZE },
              (_, i) => `M.5 ${centre(i)}H7.5M${centre(i)} .5V7.5`,
            ).join("")}
          />
          {lines.map(([a, b]) => (
            <line
              key={`${a.join()}-${b.join()}`}
              className="board-line"
              x1={centre(a[0])}
              y1={centre(a[1])}
              x2={centre(b[0])}
              y2={centre(b[1])}
            />
          ))}
        </svg>
        {Array.from({ length: SIZE * SIZE }, (_, index) => {
          const x = index % SIZE;
          const y = Math.floor(index / SIZE);
          const given = isGiven(x, y);
          const yours = own.some(([ox, oy]) => ox === x && oy === y);
          return (
            <button
              key={index}
              ref={(node) => {
                if (node) spots.current.set(`${x},${y}`, node);
                else spots.current.delete(`${x},${y}`);
              }}
              type="button"
              className="board-spot"
              data-point={given ? "given" : yours ? "yours" : undefined}
              data-clash={(given || yours) && clashes(x, y) ? "true" : undefined}
              aria-pressed={given || yours}
              aria-disabled={given || undefined}
              aria-label={`Row ${y + 1}, column ${x + 1}${given ? ", given" : ""}`}
              tabIndex={focused[0] === x && focused[1] === y ? 0 : -1}
              onClick={() => toggle(x, y)}
              onKeyDown={(event) => onKeyDown(event, x, y)}
            />
          );
        })}
      </div>
      <p className="board-status" role="status">
        {describe(points, lines.length, own.length)}
      </p>
      <div className="board-actions">
        <button
          className="btn-quiet"
          type="button"
          onClick={() => setOwn(SOLUTION.filter(([x, y]) => !isGiven(x, y)))}
        >
          Show a solution
        </button>
        <button className="btn-quiet" type="button" onClick={() => setOwn([])}>
          Clear my points
        </button>
      </div>
      <p className="board-open quiet">
        Whether 150 points fit on a 75 × 75 grid is an{" "}
        <Link href="/projects#no-three-in-line-75">open problem here</Link>.
      </p>
    </section>
  );
}
