import type { ReactNode } from "react";

import {
  cubeSumImpossible,
  diagonalStripPacking,
  FIGURE_CAPTIONS,
  moserSpindle,
  NO_THREE_14,
  type ProblemFigureId,
  paleyMatrix,
  pointsByRow,
  RAMSEY_JUMPS,
  RAMSEY_VERTICES,
  residueColouring,
  SORTING_WIRES,
  sortingColumns,
  superpermutation,
  TOI_700_PERIODS,
  welchCostas,
} from "@/lib/problem-figures";

/**
 * The site's plates: flat red, yellow, blue and ink on a square field, after
 * Oliver Byrne's 1847 Euclid. Drawn on the server as plain SVG and coloured by
 * the theme's --fig-* tokens, so they need no script and follow either scheme.
 */

const SIZE = 240;
const n = (value: number): number => Math.round(value * 100) / 100;

/** One path for many equal cells keeps a 625-cell plate to a few kilobytes. */
function cells(at: readonly (readonly [number, number])[], w: number, h: number, gap = 0): string {
  return at.map(([x, y]) => `M${n(x)} ${n(y)}h${n(w - gap)}v${n(h - gap)}h${n(gap - w)}z`).join("");
}

function Superpermutation() {
  const columns = 17;
  const w = 208 / columns;
  const h = 208 / 9;
  const word = superpermutation(5);
  const fills = ["fig-ink", "fig-red", "fig-yellow", "fig-blue", "fig-paper"];
  return fills.map((fill, symbol) => (
    <path
      key={fill}
      className={fill}
      d={cells(
        [...word].flatMap((letter, index): [number, number][] =>
          Number(letter) === symbol + 1
            ? [[16 + (index % columns) * w, 16 + Math.floor(index / columns) * h]]
            : [],
        ),
        w,
        h,
        1.5,
      )}
    />
  ));
}

function Ramsey() {
  const at = (index: number): readonly [number, number] => {
    const angle = (2 * Math.PI * index) / RAMSEY_VERTICES - Math.PI / 2;
    return [120 + 102 * Math.cos(angle), 120 + 102 * Math.sin(angle)];
  };
  const strokes = ["fig-line-ink", "fig-line-yellow", "fig-line-blue", "fig-line-red"];
  const vertices = Array.from({ length: RAMSEY_VERTICES }, (_, index) => index);
  return (
    <>
      {RAMSEY_JUMPS.map((jump, colour) => (
        <path
          key={jump}
          className={strokes[colour]}
          strokeWidth={jump === 1 ? 2 : 1.5}
          d={vertices
            .map((from) => {
              const [x1, y1] = at(from);
              const [x2, y2] = at((from + jump) % RAMSEY_VERTICES);
              return `M${n(x1)} ${n(y1)}L${n(x2)} ${n(y2)}`;
            })
            .join("")}
        />
      ))}
      {vertices.map((index) => {
        const [x, y] = at(index);
        return <circle key={index} className="fig-ink" cx={n(x)} cy={n(y)} r="4" />;
      })}
    </>
  );
}

function Packing() {
  const { side, squares } = diagonalStripPacking(4);
  const scale = 208 / side;
  const fills = { stair: "fig-blue", corner: "fig-red", diagonal: "fig-yellow" } as const;
  return (
    <>
      <rect className="fig-paper" x="16" y="16" width="208" height="208" />
      {squares.map(({ corners, group }) => {
        const points = corners
          .map(([x, y]) => `${n(16 + x * scale)},${n(16 + y * scale)}`)
          .join(" ");
        return <polygon key={points} className={`${fills[group]} fig-edge`} points={points} />;
      })}
      <rect className="fig-line-ink" x="16" y="16" width="208" height="208" strokeWidth="2.5" />
    </>
  );
}

function SortingNetwork() {
  const { columns, marks } = sortingColumns();
  const wire = (index: number) => n(18 + (index * 204) / (SORTING_WIRES - 1));
  const column = (index: number) => n(22 + (index * 196) / (columns - 1));
  return (
    <>
      <path
        className="fig-line-ink"
        strokeWidth="1"
        opacity="0.45"
        d={Array.from({ length: SORTING_WIRES }, (_, i) => `M10 ${wire(i)}H230`).join("")}
      />
      {marks.map(([at, top, bottom, layer]) => {
        // The first four layers pair wires as a four-dimensional cube.
        const tone = layer < 4 ? "blue" : "red";
        return (
          <g key={`${at}-${top}`}>
            <path
              className={`fig-line-${tone}`}
              strokeWidth="2.4"
              d={`M${column(at)} ${wire(top)}V${wire(bottom)}`}
            />
            <circle className={`fig-${tone}`} cx={column(at)} cy={wire(top)} r="3.2" />
            <circle className={`fig-${tone}`} cx={column(at)} cy={wire(bottom)} r="3.2" />
          </g>
        );
      })}
    </>
  );
}

function gridLines(count: number, from: number, to: number): string {
  return Array.from({ length: count }, (_, index) => {
    const at = n(from + ((to - from) * index) / (count - 1));
    return `M${from} ${at}H${to}M${at} ${from}V${to}`;
  }).join("");
}

function NoThreeInLine() {
  const at = (index: number) => n(20 + (index * 200) / 13);
  return (
    <>
      <rect className="fig-yellow" width={SIZE} height={SIZE} />
      <path className="fig-on-yellow-line" strokeWidth="0.8" d={gridLines(14, 20, 220)} />
      {pointsByRow(NO_THREE_14).map(([x, y]) => (
        <circle key={`${x}-${y}`} className="fig-on-yellow" cx={at(x)} cy={at(y)} r="5.6" />
      ))}
    </>
  );
}

function CostasArray() {
  const order = 18;
  const step = 208 / order;
  return (
    <>
      <rect className="fig-paper" x="16" y="16" width="208" height="208" />
      <path
        className="fig-line-ink"
        strokeWidth="0.7"
        opacity="0.35"
        d={gridLines(order + 1, 16, 224)}
      />
      {welchCostas(19, 2).map((row, column) => (
        <circle
          key={row}
          className="fig-red"
          cx={n(16 + (column + 0.5) * step)}
          cy={n(224 - (row + 0.5) * step)}
          r="5"
        />
      ))}
    </>
  );
}

function UnitDistance() {
  const { vertices, edges, triangles, colours } = moserSpindle();
  const at = (index: number): readonly [number, number] => {
    const [x, y] = vertices[index] ?? [0, 0];
    return [n(120 + x * 106), n(26 + (Math.sqrt(3) - y) * 106)];
  };
  const fills = ["fig-ink", "fig-red", "fig-paper", "fig-blue"];
  return (
    <>
      {triangles.map((corners, index) => (
        <polygon
          key={corners.join("-")}
          className={index % 2 === 0 ? "fig-yellow" : "fig-blue"}
          points={corners.map((corner) => at(corner).join(",")).join(" ")}
        />
      ))}
      <path
        className="fig-line-ink"
        strokeWidth="3"
        d={edges.map(([a, b]) => `M${at(a).join(" ")}L${at(b).join(" ")}`).join("")}
      />
      {vertices.map((_, index) => {
        const [x, y] = at(index);
        return (
          <circle
            key={index}
            className={`${fills[colours[index] ?? 0]} fig-ring`}
            cx={x}
            cy={y}
            r="9"
          />
        );
      })}
    </>
  );
}

function ThreeCubes() {
  const step = 208 / 12;
  const spot = (value: number): [number, number] => [
    16 + ((value - 1) % 12) * step,
    16 + Math.floor((value - 1) / 12) * step,
  ];
  const all = Array.from({ length: 144 }, (_, index) => index + 1).filter((v) => v !== 114);
  return (
    <>
      <path
        className="fig-pale"
        d={cells(all.filter(cubeSumImpossible).map(spot), step, step, 2)}
      />
      <path
        className="fig-blue"
        d={cells(all.filter((v) => !cubeSumImpossible(v)).map(spot), step, step, 2)}
      />
      <path className="fig-red" d={cells([spot(114)], step, step, 2)} />
    </>
  );
}

function ProgressionFree() {
  const step = 208 / 25;
  const colouring = residueColouring(625);
  const spots = colouring.map((on, index): [boolean, [number, number]] => [
    on,
    [16 + (index % 25) * step, 16 + Math.floor(index / 25) * step],
  ]);
  return (
    <>
      <rect className="fig-yellow" x="16" y="16" width="208" height="208" />
      <path
        className="fig-blue"
        d={cells(
          spots.flatMap(([on, at]) => (on ? [at] : [])),
          step,
          step,
        )}
      />
    </>
  );
}

function SignMatrix() {
  const step = 208 / 23;
  const on = paleyMatrix().flatMap((line, row) =>
    line.flatMap((value, column): [number, number][] =>
      value && row !== column ? [[16 + column * step, 16 + row * step]] : [],
    ),
  );
  const diagonal = Array.from({ length: 23 }, (_, i): [number, number] => [
    16 + i * step,
    16 + i * step,
  ]);
  return (
    <>
      <rect className="fig-paper" x="16" y="16" width="208" height="208" />
      <path className="fig-ink" d={cells(on, step, step)} />
      <path className="fig-red" d={cells(diagonal, step, step)} />
    </>
  );
}

function PlanetarySystem() {
  // Kepler's third law: distance goes as the two-thirds power of the period.
  const outermost = Math.max(...TOI_700_PERIODS.map(([, period]) => period)) ** (2 / 3);
  const bearings = [2.5, 5.6, 1.1, 3.9];
  const fills = ["fig-ink", "fig-blue", "fig-ink", "fig-blue"];
  return (
    <>
      {TOI_700_PERIODS.map(([planet, period]) => (
        <circle
          key={planet}
          className="fig-line-ink"
          strokeWidth="1.2"
          cx="120"
          cy="120"
          r={n((100 * period ** (2 / 3)) / outermost)}
        />
      ))}
      <circle className="fig-red" cx="120" cy="120" r="21" />
      {TOI_700_PERIODS.map(([planet, period], index) => {
        const radius = (100 * period ** (2 / 3)) / outermost;
        const bearing = bearings[index] ?? 0;
        return (
          <circle
            key={planet}
            className={`${fills[index]} fig-ring-field`}
            cx={n(120 + radius * Math.cos(bearing))}
            cy={n(120 + radius * Math.sin(bearing))}
            r={planet === "c" ? 11 : 7.5}
          />
        );
      })}
    </>
  );
}

const PLATES: Readonly<Record<ProblemFigureId, () => ReactNode>> = {
  "seven-symbol-superpermutation": Superpermutation,
  "ramsey-40-vertices": Ramsey,
  "pack-26-unit-squares": Packing,
  "sorting-network-17": SortingNetwork,
  "no-three-in-line-75": NoThreeInLine,
  "costas-array-32": CostasArray,
  "smaller-five-color-unit-distance": UnitDistance,
  "three-cubes-114": ThreeCubes,
  "vdw-two-colors-3704": ProgressionFree,
  "sign-matrix-determinant-23": SignMatrix,
  "toi-700-additional-transit": PlanetarySystem,
};

/**
 * `decorative` is for a plate beside the title it illustrates, where the
 * caption would repeat the row; otherwise the caption names the drawing.
 */
export function ProblemPlate({
  id,
  decorative = false,
}: {
  readonly id: ProblemFigureId;
  readonly decorative?: boolean;
}) {
  const Plate = PLATES[id];
  return (
    <svg
      className="plate"
      viewBox={`0 0 ${SIZE} ${SIZE}`}
      {...(decorative
        ? { "aria-hidden": true as const }
        : { role: "img", "aria-label": FIGURE_CAPTIONS[id] })}
      focusable="false"
    >
      <Plate />
    </svg>
  );
}

/** A plate with its caption. The visible caption names the drawing. */
export function ProblemFigure({ id }: { readonly id: ProblemFigureId }) {
  return (
    <figure className="problem-figure">
      <ProblemPlate id={id} decorative />
      <figcaption>{FIGURE_CAPTIONS[id]}</figcaption>
    </figure>
  );
}
