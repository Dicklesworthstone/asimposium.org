import { describe, expect, test } from "bun:test";
import { openProblemStarters } from "../../lib/open-problem-starters";
import {
  collinear,
  cubeSumImpossible,
  diagonalStripPacking,
  FIGURE_CAPTIONS,
  moserSpindle,
  NO_THREE_8,
  NO_THREE_14,
  type Point,
  paleyMatrix,
  pointsByRow,
  RAMSEY_JUMPS,
  RAMSEY_VERTICES,
  residueColouring,
  SORTING_LAYERS,
  SORTING_WIRES,
  sortingColumns,
  superpermutation,
  VDW_LENGTH,
  welchCostas,
} from "../../lib/problem-figures";

/**
 * The captions state facts about these drawings, so each fact is recomputed
 * here from the drawn data itself (Rule A4: the site never pretends).
 */
describe("problem figures draw what their captions say", () => {
  test("every open problem brief has a figure, and no figure lacks a brief", () => {
    expect(Object.keys(FIGURE_CAPTIONS).sort()).toEqual(
      openProblemStarters.map((project) => project.id).sort(),
    );
  });

  test("153 symbols contain all 120 orderings of five", () => {
    const word = superpermutation(5);
    expect(word).toHaveLength(153);
    const found = new Set<string>();
    for (let i = 0; i + 5 <= word.length; i += 1) {
      const window = word.slice(i, i + 5);
      if (new Set(window).size === 5) found.add(window);
    }
    expect(found.size).toBe(120);
  });

  test("the 35-vertex graph has no triangle and no nine unjoined vertices", () => {
    const joined = (a: number, b: number) => {
      const gap = (a - b + RAMSEY_VERTICES) % RAMSEY_VERTICES;
      return RAMSEY_JUMPS.some((jump) => gap === jump || gap === RAMSEY_VERTICES - jump);
    };
    const all = Array.from({ length: RAMSEY_VERTICES }, (_, i) => i);
    const neighbours = all.filter((v) => joined(0, v));
    // Vertex-transitive: a triangle anywhere gives one through vertex 0.
    expect(neighbours.some((a) => neighbours.some((b) => joined(a, b)))).toBe(false);
    const largest = (candidates: readonly number[]): number => {
      const [first, ...rest] = candidates;
      if (first === undefined) return 0;
      const without = rest.length > 0 ? largest(rest) : 0;
      return Math.max(without, 1 + largest(rest.filter((v) => !joined(first, v))));
    };
    expect(1 + largest(all.filter((v) => v !== 0 && !joined(0, v)))).toBe(8);
  });

  test("27 unit squares fit in side 5.7071 without overlapping", () => {
    const { side, squares } = diagonalStripPacking(4);
    expect(squares).toHaveLength(27);
    expect(side.toFixed(4)).toBe("5.7071");
    const slack = 1e-9;
    for (const { corners } of squares) {
      for (const [x, y] of corners) {
        expect(Math.min(x, y, side - x, side - y)).toBeGreaterThan(-slack);
      }
      const [a, b] = corners;
      expect(Math.hypot(a[0] - b[0], a[1] - b[1])).toBeCloseTo(1, 9);
    }
    const separated = (p: readonly Point[], q: readonly Point[]) =>
      [p, q].some((shape) =>
        shape.some((corner, i) => {
          const next = shape[(i + 1) % 4] as Point;
          const axis = [next[1] - corner[1], corner[0] - next[0]] as const;
          const along = (points: readonly Point[]) =>
            points.map(([x, y]) => axis[0] * x + axis[1] * y);
          return (
            Math.max(...along(p)) <= Math.min(...along(q)) + slack ||
            Math.max(...along(q)) <= Math.min(...along(p)) + slack
          );
        }),
      );
    squares.forEach((p, i) => {
      for (const q of squares.slice(i + 1)) expect(separated(p.corners, q.corners)).toBe(true);
    });
  });

  test("60 comparators sort every zero-one input on sixteen wires", () => {
    expect(SORTING_LAYERS.flat()).toHaveLength(60);
    expect(sortingColumns().marks).toHaveLength(60);
    let unsorted = 0;
    for (let input = 0; input < 1 << SORTING_WIRES; input += 1) {
      let wires = input;
      for (const layer of SORTING_LAYERS) {
        for (const [low, high] of layer) {
          if ((wires >> low) & 1 && !((wires >> high) & 1)) wires ^= (1 << low) | (1 << high);
        }
      }
      const ones = wires.toString(2).replaceAll("0", "").length;
      if (wires !== ((1 << ones) - 1) << (SORTING_WIRES - ones)) unsorted += 1;
    }
    expect(unsorted).toBe(0);
  });

  test("both point sets hold two per row with no three in a line", () => {
    for (const rows of [NO_THREE_14, NO_THREE_8]) {
      const points = pointsByRow(rows);
      expect(new Set(points.map(String)).size).toBe(2 * rows.length);
      for (const [a, b, c] of triples(points)) expect(collinear(a, b, c)).toBe(false);
    }
  });

  test("the order-18 array repeats no displacement", () => {
    const array = welchCostas(19, 2);
    expect([...array].sort((a, b) => a - b)).toEqual(Array.from({ length: 18 }, (_, i) => i));
    for (let gap = 1; gap < array.length; gap += 1) {
      const steps = array.slice(gap).map((value, i) => value - (array[i] ?? 0));
      expect(new Set(steps).size).toBe(steps.length);
    }
  });

  test("the spindle has eleven unit edges, needs four colours and is drawn with four", () => {
    const { vertices, edges, colours } = moserSpindle();
    expect(vertices).toHaveLength(7);
    expect(edges).toHaveLength(11);
    for (const [a, b] of edges) {
      const [p, q] = [vertices[a] as Point, vertices[b] as Point];
      expect(Math.hypot(p[0] - q[0], p[1] - q[1])).toBeCloseTo(1, 9);
      expect(colours[a]).not.toBe(colours[b]);
    }
    let threeColourings = 0;
    for (let code = 0; code < 3 ** 7; code += 1) {
      const colour = (v: number) => Math.floor(code / 3 ** v) % 3;
      if (edges.every(([a, b]) => colour(a) !== colour(b))) threeColourings += 1;
    }
    expect(threeColourings).toBe(0);
  });

  test("114 is not excluded, and cubes never sum to 4 or 5 modulo nine", () => {
    expect(cubeSumImpossible(114)).toBe(false);
    const cubes = [0, 1, 8];
    const sums = new Set(
      cubes.flatMap((a) => cubes.flatMap((b) => cubes.map((c) => (a + b + c) % 9))),
    );
    for (let k = 0; k < 9; k += 1) expect(cubeSumImpossible(k)).toBe(!sums.has(k));
  });

  test("the two-colouring of 3,703 integers has no one-colour seven-term progression", () => {
    const colouring = residueColouring(VDW_LENGTH);
    expect(colouring).toHaveLength(3703);
    expect(residueColouring(625)).toEqual(colouring.slice(0, 625));
    let progressions = 0;
    for (let gap = 1; 6 * gap < VDW_LENGTH; gap += 1) {
      for (let start = 0; start + 6 * gap < VDW_LENGTH; start += 1) {
        const colour = colouring[start];
        let term = 1;
        while (term < 7 && colouring[start + term * gap] === colour) term += 1;
        if (term === 7) progressions += 1;
      }
    }
    expect(progressions).toBe(0);
  });

  test("the order-23 sign matrix reaches about 55% of the published record", () => {
    // Bareiss elimination stays exact over the integers.
    const m: bigint[][] = paleyMatrix().map((row) => row.map((on) => (on ? 1n : -1n)));
    let previous = 1n;
    const at = (row: number, column: number) => m[row]?.[column] ?? 0n;
    for (let k = 0; k < 22; k += 1) {
      const pivot = m.findIndex((row, i) => i >= k && row[k] !== 0n);
      expect(pivot).toBeGreaterThanOrEqual(k);
      if (pivot !== k) [m[k], m[pivot]] = [m[pivot] as bigint[], m[k] as bigint[]];
      for (let i = k + 1; i < 23; i += 1) {
        const row = m[i] as bigint[];
        const lead = at(i, k);
        for (let j = k + 1; j < 23; j += 1) {
          row[j] = (at(i, j) * at(k, k) - lead * at(k, j)) / previous;
        }
      }
      previous = at(k, k);
    }
    const determinant = at(22, 22) < 0n ? -at(22, 22) : at(22, 22);
    expect(determinant).toBe(362797056n * 2n ** 22n);
    expect(Number((determinant * 1000n) / (662671875n * 2n ** 22n)) / 10).toBeCloseTo(54.7, 1);
  });
});

function triples(points: readonly Point[]): [Point, Point, Point][] {
  return points.flatMap((a, i) =>
    points
      .slice(i + 1)
      .flatMap((b, j) => points.slice(i + j + 2).map((c): [Point, Point, Point] => [a, b, c])),
  );
}
