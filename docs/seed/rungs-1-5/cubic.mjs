// Fixed operator-side census for the third seed. The labels are 0 through n-1.
// Odd n would give odd degree sum. Below four no vertex has three neighbours.
import { readFileSync } from "node:fs";

// The separate constructor supplies a witness before the answer key is opened.
const target = new Uint16Array(10);
for (const [a, b] of JSON.parse(readFileSync(0, "utf8"))) {
  target[a] |= 1 << b;
  target[b] |= 1 << a;
}
let matches = 0;

function census(n) {
  const adjacent = new Uint16Array(n);
  const degree = new Uint8Array(n);
  const all = (1 << n) - 1;
  let generated = 0;
  let connected = 0;
  let withoutCycle = 0;
  let firstWitness;

  function cycle(v, unseen) {
    if (!unseen) return (adjacent[v] & 1) !== 0;
    let choices = adjacent[v] & unseen;
    while (choices) {
      const bit = choices & -choices;
      if (cycle(31 - Math.clz32(bit), unseen ^ bit)) return true;
      choices ^= bit;
    }
    return false;
  }

  function inspect() {
    generated++;
    let reached = 1;
    let frontier = 1;
    while (frontier && reached !== all) {
      const bit = frontier & -frontier;
      const added = adjacent[31 - Math.clz32(bit)] & ~reached;
      reached |= added;
      frontier = (frontier ^ bit) | added;
    }
    if (reached !== all) return;
    connected++;
    if (cycle(0, all ^ 1)) return;
    withoutCycle++;
    if (n === target.length && adjacent.every((bits, i) => bits === target[i])) matches++;
    if (!firstWitness) {
      firstWitness = [];
      for (let a = 0; a < n; a++) {
        for (let b = a + 1; b < n; b++) {
          if (adjacent[a] & (1 << b)) firstWitness.push([a, b]);
        }
      }
    }
  }

  // Finish the least unfinished vertex. Its neighbours with smaller labels
  // are fixed. Choosing each remaining subset in increasing order gives
  // exactly one path to each labeled graph, with no symmetry quotient.
  function extend(v, start, needed) {
    if (needed === 0) {
      do {
        v++;
      } while (v < n && degree[v] === 3);
      if (v === n) inspect();
      else extend(v, v + 1, 3 - degree[v]);
      return;
    }
    for (let w = start; w <= n - needed; w++) {
      if (degree[w] === 3) continue;
      adjacent[v] |= 1 << w;
      adjacent[w] |= 1 << v;
      degree[w]++;
      extend(v, w + 1, needed - 1);
      degree[w]--;
      adjacent[w] ^= 1 << v;
      adjacent[v] ^= 1 << w;
    }
  }

  extend(0, 1, 3);
  return { vertices: n, generated, connected, withoutCycle, firstWitness };
}

const counts = [4, 6, 8, 10].map(census);
console.log(JSON.stringify({ counts, matches }));
