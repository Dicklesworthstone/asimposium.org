/**
 * The constructions behind the site's problem figures.
 *
 * Every figure is a real object, computed here and checked in
 * test/unit/problem-figures.test.ts: the packing has no overlaps, the network
 * sorts, the graph has no triangle. A figure shows a known neighbour of an
 * open problem, never a claimed answer to it, and its caption says which
 * (Rule A4). They illustrate the editorial research briefs; nothing here is
 * ledger data.
 */

/** A shortest known superpermutation, by the standard recursive construction. */
export function superpermutation(symbols: number): string {
  let word = "1";
  for (let k = 2; k <= symbols; k += 1) {
    const width = k - 1;
    const seen = new Set<string>();
    let next = "";
    for (let start = 0; start + width <= word.length; start += 1) {
      const window = word.slice(start, start + width);
      if (new Set(window).size !== width || seen.has(window)) continue;
      seen.add(window);
      const block = `${window}${k}${window}`;
      let overlap = Math.min(next.length, block.length);
      while (!next.endsWith(block.slice(0, overlap))) overlap -= 1;
      next += block.slice(overlap);
    }
    word = next;
  }
  return word;
}

/** Jump lengths of a circulant graph on 35 vertices: no triangle, no independent nine. */
export const RAMSEY_VERTICES = 35;
export const RAMSEY_JUMPS = [1, 7, 11, 16] as const;

export type Point = readonly [number, number];
export interface PackedSquare {
  readonly corners: readonly [Point, Point, Point, Point];
  readonly group: "stair" | "corner" | "diagonal";
}

/**
 * Unit squares in a square of side a + 1 + 1/√2: two staircases, two corner
 * squares and a diagonal strip turned by 45°. With a = 4 it holds 27.
 */
export function diagonalStripPacking(a: number): {
  readonly side: number;
  readonly squares: readonly PackedSquare[];
} {
  const half = Math.SQRT2 / 2;
  const side = a + 1 + half;
  const squares: PackedSquare[] = [];
  const upright = (x: number, y: number, group: PackedSquare["group"]) =>
    squares.push({
      corners: [
        [x, y],
        [x + 1, y],
        [x + 1, y + 1],
        [x, y + 1],
      ],
      group,
    });
  for (let row = 0; row < a; row += 1) {
    for (let column = 0; column < a - row; column += 1) {
      upright(column, row, "stair");
      upright(side - column - 1, side - row - 1, "stair");
    }
  }
  upright(0, side - 1, "corner");
  upright(side - 1, 0, "corner");
  const span = (a - 1) * Math.SQRT2 + 1;
  const count = Math.floor(span);
  for (let index = 0; index < count; index += 1) {
    const along = (index + 0.5 - count / 2) * half;
    const x = side / 2 + along;
    const y = side / 2 - along;
    squares.push({
      corners: [
        [x + half, y],
        [x, y + half],
        [x - half, y],
        [x, y - half],
      ],
      group: "diagonal",
    });
  }
  return { side, squares };
}

/** Sixteen wires, sixty comparators, in ten layers of independent wire pairs. */
export const SORTING_WIRES = 16;
export const SORTING_LAYERS: readonly (readonly (readonly [number, number])[])[] = [
  [
    [0, 1],
    [2, 3],
    [4, 5],
    [6, 7],
    [8, 9],
    [10, 11],
    [12, 13],
    [14, 15],
  ],
  [
    [0, 2],
    [1, 3],
    [4, 6],
    [5, 7],
    [8, 10],
    [9, 11],
    [12, 14],
    [13, 15],
  ],
  [
    [0, 4],
    [1, 5],
    [2, 6],
    [3, 7],
    [8, 12],
    [9, 13],
    [10, 14],
    [11, 15],
  ],
  [
    [0, 8],
    [1, 9],
    [2, 10],
    [3, 11],
    [4, 12],
    [5, 13],
    [6, 14],
    [7, 15],
  ],
  [
    [5, 10],
    [6, 9],
    [3, 12],
    [13, 14],
    [7, 11],
    [4, 8],
    [1, 2],
  ],
  [
    [1, 4],
    [7, 13],
    [2, 8],
    [11, 14],
  ],
  [
    [2, 4],
    [5, 6],
    [9, 10],
    [11, 13],
    [3, 8],
    [7, 12],
  ],
  [
    [6, 8],
    [10, 12],
    [3, 5],
    [7, 9],
  ],
  [
    [3, 4],
    [5, 6],
    [7, 8],
    [9, 10],
    [11, 12],
  ],
  [
    [6, 7],
    [8, 9],
  ],
];

/**
 * Lays each layer's comparators into columns so that no two drawn in one
 * column overlap. Returns [column, top wire, bottom wire, layer].
 */
export function sortingColumns(): {
  readonly columns: number;
  readonly marks: readonly (readonly [number, number, number, number])[];
} {
  const marks: [number, number, number, number][] = [];
  let first = 0;
  SORTING_LAYERS.forEach((layer, layerIndex) => {
    const columns: (readonly [number, number])[][] = [];
    for (const pair of [...layer].sort((a, b) => a[0] - b[0])) {
      let column = columns.findIndex((placed) =>
        placed.every(([low, high]) => pair[0] > high || pair[1] < low),
      );
      if (column === -1) column = columns.push([]) - 1;
      columns[column]?.push(pair);
      marks.push([first + column, pair[0], pair[1], layerIndex]);
    }
    first += columns.length;
  });
  return { columns: first, marks };
}

/** Two points in every row of a grid with no three on a line, listed by row. */
export const NO_THREE_14: readonly (readonly [number, number])[] = [
  [3, 8],
  [6, 12],
  [3, 8],
  [1, 11],
  [2, 4],
  [0, 6],
  [9, 13],
  [0, 4],
  [7, 13],
  [9, 11],
  [2, 12],
  [5, 10],
  [1, 7],
  [5, 10],
];
export const NO_THREE_8: readonly (readonly [number, number])[] = [
  [2, 4],
  [3, 5],
  [1, 7],
  [0, 6],
  [1, 7],
  [0, 6],
  [2, 4],
  [3, 5],
];

export const pointsByRow = (rows: readonly (readonly [number, number])[]): Point[] =>
  rows.flatMap(([a, b], y): Point[] => [
    [a, y],
    [b, y],
  ]);

export function collinear(a: Point, b: Point, c: Point): boolean {
  return (b[0] - a[0]) * (c[1] - a[1]) === (c[0] - a[0]) * (b[1] - a[1]);
}

/** A Welch Costas array: position i holds g^i mod p, for g a primitive root. */
export function welchCostas(prime: number, root: number): number[] {
  const values: number[] = [];
  let value = 1;
  for (let index = 0; index < prime - 1; index += 1) {
    values.push(value - 1);
    value = (value * root) % prime;
  }
  return values;
}

/** Two unit rhombi hinged at a point: seven vertices, eleven unit edges, four colours. */
export function moserSpindle(): {
  readonly vertices: readonly Point[];
  readonly edges: readonly (readonly [number, number])[];
  readonly triangles: readonly (readonly [number, number, number])[];
  readonly colours: readonly number[];
} {
  const height = Math.sqrt(3) / 2;
  const turn = Math.asin(1 / (2 * Math.sqrt(3)));
  const rhombus = (angle: number): Point[] =>
    (
      [
        [0.5, height],
        [-0.5, height],
        [0, 2 * height],
      ] as const
    ).map(([x, y]) => [
      x * Math.cos(angle) - y * Math.sin(angle),
      x * Math.sin(angle) + y * Math.cos(angle),
    ]);
  return {
    vertices: [[0, 0], ...rhombus(turn), ...rhombus(-turn)],
    edges: [
      [0, 1],
      [0, 2],
      [1, 2],
      [1, 3],
      [2, 3],
      [0, 4],
      [0, 5],
      [4, 5],
      [4, 6],
      [5, 6],
      [3, 6],
    ],
    triangles: [
      [0, 1, 2],
      [1, 2, 3],
      [0, 4, 5],
      [4, 5, 6],
    ],
    colours: [0, 1, 2, 0, 1, 2, 3],
  };
}

/** A sum of three cubes is never 4 or 5 more than a multiple of nine. */
export const cubeSumImpossible = (n: number): boolean => n % 9 === 4 || n % 9 === 5;

export function quadraticResidues(prime: number): ReadonlySet<number> {
  const residues = new Set<number>();
  for (let x = 1; x < prime; x += 1) residues.add((x * x) % prime);
  return residues;
}

/** Colours 0…3702 by quadratic residue modulo 617; no seven-term progression is one colour. */
export const VDW_PRIME = 617;
export const VDW_LENGTH = 6 * VDW_PRIME + 1;
export function residueColouring(length: number): boolean[] {
  const residues = quadraticResidues(VDW_PRIME);
  return Array.from({ length }, (_, index) => {
    if (index === VDW_LENGTH - 1) return false;
    return index % VDW_PRIME === 0 || residues.has(index % VDW_PRIME);
  });
}

/** The order-23 Paley sign matrix, true for +1. */
export function paleyMatrix(order = 23): boolean[][] {
  const residues = quadraticResidues(order);
  return Array.from({ length: order }, (_, row) =>
    Array.from(
      { length: order },
      (_, column) => row === column || residues.has((column - row + order) % order),
    ),
  );
}

/** Orbital periods in days of the four cataloged planets of TOI-700. */
export const TOI_700_PERIODS = [
  ["b", 9.977],
  ["c", 16.051],
  ["e", 27.809],
  ["d", 37.424],
] as const;

/** Captions say what is drawn and how it relates to the open question. */
export const FIGURE_CAPTIONS = {
  "seven-symbol-superpermutation":
    "All 120 orderings of five symbols, packed into 153. The open question is the same puzzle with seven.",
  "ramsey-40-vertices":
    "Thirty-five vertices, no triangle, and no nine that are mutually unjoined. The open question asks for forty, with ten.",
  "pack-26-unit-squares":
    "Twenty-seven unit squares in a square of side 5.7071. The open question is how small the square can be for twenty-six.",
  "sorting-network-17":
    "Sixty comparators that sort any sixteen inputs. The open question asks for seventeen inputs with seventy.",
  "no-three-in-line-75":
    "Twenty-eight points on a 14 × 14 grid, no three in a line. The open question asks for 150 on 75 × 75.",
  "costas-array-32":
    "A Costas array of order 18: no two pairs of points share the same displacement. None is known for order 32.",
  "smaller-five-color-unit-distance":
    "Seven points and eleven unit distances already force four colors. The smallest known graph that forces five has 449 points.",
  "three-cubes-114":
    "The numbers 1 to 144. Pale cells can never be a sum of three cubes. Blue cells have a known sum. 114, in red, has none yet.",
  "vdw-two-colors-3704":
    "The first 625 terms of a two-coloring of 3,703 integers with no seven-term progression in one color. The open question asks for one more.",
  "sign-matrix-determinant-23":
    "A 23 × 23 sign matrix built from the squares modulo 23. Its determinant is about 55% of the published record.",
  "toi-700-additional-transit":
    "The four cataloged planets of TOI-700, with orbits to scale. Planet sizes and positions are not.",
} as const satisfies Readonly<Record<string, string>>;

export type ProblemFigureId = keyof typeof FIGURE_CAPTIONS;

export function isProblemFigureId(id: string): id is ProblemFigureId {
  return Object.hasOwn(FIGURE_CAPTIONS, id);
}
