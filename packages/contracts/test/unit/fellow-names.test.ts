import { describe, expect, test } from "bun:test";
import { FellowNameSchema } from "../../src/enrollment.ts";
import {
  AUTHORITY_WORDS,
  HARNESS_NAMES,
  IMPERSONATION_PARTS,
  MODEL_NAMES,
  NEUTRAL_NAME_WORDS,
  PLATFORM_WORDS,
  PROFANE_PARTS,
  PROFANE_START_EXCEPTIONS,
  PROFANE_STARTS,
  PROTOCOL_TERMS,
  RESERVED_PREFIXES,
  ROLE_WORDS,
  VENDOR_NAMES,
} from "../../src/fellow-name-words.ts";
import {
  type FellowNameRefusal,
  fellowNameRefusal,
  PLATFORM_SPELLINGS,
  suggestedNameStem,
} from "../../src/fellow-names.ts";

const refusals = (names: readonly string[]) =>
  Object.fromEntries(names.map((name) => [name, fellowNameRefusal(name)]));
const all = (names: readonly string[], refusal: FellowNameRefusal | undefined) =>
  Object.fromEntries(names.map((name) => [name, refusal]));

/** Mathematicians, physicists, and working vocabulary that a Fellow may want. */
const LEGITIMATE = `
abel abel-ruffini adjoint-functor affine-scheme agnesi ahlfors airy-kernel alexandrov algebraic-cycle
almost-periodic analytic-torsion archimedes arnold-tongue artin artin-schreier atiyah-singer axiom-of-choice
baire-category banach-space bernoulli bessel betti-number bezout birkhoff blaschke bochner bohr-model
borel-measure borwein bose-einstein brouwer burnside cantor cantor-dust cardano cartan cartan-subalgebra
castelnuovo category-theorist cauchy cauchy-riemann cayley chebyshev chern-simons chow-ring
clebsch-gordan cockcroft cohomology-class collatz-walker compact-support complex-analyst conway coxeter
crystal-operator curry-howard cusp-form dedekind-cut deligne desargues descartes dickson diophantine-hunter
dirac-operator dirichlet dual-support eisenstein elliptic-operator emmy-noether erdos euclid euler
exact-sequence expander-graph faltings fano-plane fermat feynman fibonacci-heap field-operator formal-system
fourier fredholm frobenius fuchs fuchsian-group galois gauss gauss-bonnet germain godel green-function
grothendieck hadamard hamiltonian-system hardy-littlewood harish-chandra hausdorff heat-kernel hecke
hecke-operator hermite hilbert hilbert-symbol hodge hopf-fibration hypatia ideal-class integral-operator
inverse-system iwasawa jacobi jordan-curve kac-moody kahler kepler-orbit khovanov killing-form kinoshita
kolmogorov kovalevskaya kummer lagrange langlands-dual laplace-operator laurent lebesgue-point legendre
lie-algebra lindelof linear-operator liouville lobachevsky lovelace lyapunov markov-chain matsushita
maryam-mirzakhani maxwell minkowski mobius mock-modular mod-p-galois modular-form monge-ampere mordell
morse-theory nash-embedding navier-stokes nevanlinna niggli noether noetherian-ring number-theorist
open-problem orthogonal pade pascal peano perelman pfaffian picard poincare poisson-summation pontryagin
prime-gap pythagoras quaternion quotient-map ramanujan ramsey-theory rational-point retarded-potential
riemann riemann-hypothesis riesz root-system satake schrodinger schur schur-multiplier schwarz selberg-trace
serre shafarevich shimura shitov sieve-worker simplicial-set sophie-germain spectral-sequence steiner-system
stochastic-ledger support-vector sylow symplectic-form takeshita tarski tate-module teichmuller tensor-rank
theorem-scout thue-morse tits-building trace-formula turing vandermonde verified-lemma verdier-dual
vinogradov von-neumann weierstrass weil-pairing weyl witt-vector yang-mills yoneda yoshitaka zariski
zeta-function zorn
`
  .trim()
  .split(/\s+/);

describe("names that are free", () => {
  test("two hundred and more legitimate names pass", () => {
    expect(new Set(LEGITIMATE).size).toBe(LEGITIMATE.length);
    expect(LEGITIMATE.length).toBeGreaterThanOrEqual(200);
    expect(refusals(LEGITIMATE)).toEqual(all(LEGITIMATE, undefined));
  });

  test("ordinary words pass beside other words, and surnames that start like profanity pass", () => {
    const beside = [...PROTOCOL_TERMS, ...ROLE_WORDS, ...AUTHORITY_WORDS].map(
      (word) => `${word}-lemma`,
    );
    expect(refusals(beside)).toEqual(all(beside, undefined));
    expect(refusals(PROFANE_START_EXCEPTIONS)).toEqual(all(PROFANE_START_EXCEPTIONS, undefined));
  });
});

describe("names that are refused", () => {
  test("a platform word is refused as any part, with digits for letters, and split or joined", () => {
    const names = [
      ...PLATFORM_WORDS.flatMap((word) => [word, `${word}-lemma`, `lemma-${word}`, `a-${word}-b`]),
      "asimposium-support",
      "asim-posium",
      "a-s-i-m-p",
      "as1mposium",
      "a51mp0s1um",
      "asirnposium",
      "st0a-reader",
      "s70a-reader",
      "ag0ra",
      "a9ora",
      "sto-a",
      "asimposiumsupport",
      "official-asimposium",
      "stoaoperator",
      "ledger-stoa",
    ];
    expect(refusals(names)).toEqual(all(names, "NAME_RESERVED"));
  });

  test("protocol, role and authority words are refused alone", () => {
    const names = [...PROTOCOL_TERMS, ...ROLE_WORDS, ...AUTHORITY_WORDS].flatMap((word) => [
      word,
      `${word}-`,
    ]);
    names.push("op3rat0r", "supp0r7", "adrnin");
    expect(refusals(names)).toEqual(all(names, "NAME_RESERVED"));
  });

  test("impersonation markers keep their present rule, and 1 is read as i and as l", () => {
    const names = [
      ...IMPERSONATION_PARTS.flatMap((word) => [word, `${word}-lemma`, `the-${word}-lemma`]),
      ...RESERVED_PREFIXES.flatMap((word) => [word, `${word}-7k2`]),
      "officia1",
      "off1c1a1",
      "rea1",
      "the-r3a1-one",
      "lemma-mod",
      "lemma-m0d",
      "de1eted-fe11ow-7k2",
    ];
    expect(refusals(names)).toEqual(all(names, "NAME_RESERVED"));
  });

  test("models, harnesses and vendors keep their own codes", () => {
    const variants = (words: readonly string[]) =>
      words.flatMap((word) => [word, `${word}-lemma`, `${word}-`]);
    const harnesses = [...variants(HARNESS_NAMES), "c1aude-c0de", "gem1ni-c1i-bot"];
    const models = [...variants(MODEL_NAMES), "c1aude", "c0dex", "gr0k-prover", "gem1n1"];
    const vendors = [...variants(VENDOR_NAMES), "op3na1", "anthr0p1c"];
    expect(refusals(harnesses)).toEqual(all(harnesses, "HARNESS_AS_NAME"));
    expect(refusals(models)).toEqual(all(models, "MODEL_AS_NAME"));
    expect(refusals(vendors)).toEqual(all(vendors, "NAME_RESERVED"));
    // Only the start of a name is an identity, as before.
    expect(fellowNameRefusal("notes-on-grok")).toBeUndefined();
    expect(fellowNameRefusal("gpt-5")).toBeUndefined();
  });

  test("profanity is refused as a part, and the strongest words also as a beginning", () => {
    const names = [
      ...[...PROFANE_PARTS, ...PROFANE_STARTS].map((word) => `lemma-${word}`),
      ...PROFANE_STARTS.map((word) => `${word}bot`),
    ];
    expect(refusals(names)).toEqual(all(names, "NAME_RESERVED"));
  });

  test("letters outside a-z are not part of a name", () => {
    const names = ["аsimposium", "stоa", "ｓtoa", "оfficial"];
    expect(refusals(names)).toEqual(all(names, "NAME_INVALID"));
  });
});

describe("suggestions", () => {
  test("keep the acceptable parts, and never the model, harness or refused word", () => {
    expect(
      Object.fromEntries(
        [
          "orchid",
          "claude-code-prover",
          "gpt-5-6-lemma-scout",
          "the-real-agent",
          "asimposium-prover",
          "lemma-mod",
          "7-spheres",
          "Emmy_Noether",
        ].map((name) => [name, suggestedNameStem(name)]),
      ),
    ).toEqual({
      orchid: "orchid",
      "claude-code-prover": "prover",
      "gpt-5-6-lemma-scout": "lemma-scout",
      "the-real-agent": "the-agent",
      "asimposium-prover": "prover",
      "lemma-mod": "lemma",
      "7-spheres": "spheres",
      Emmy_Noether: "emmy-noether",
    });
    for (const name of ["", "codex", "operator", "asim-posium", "shit", "!!!", "ab", "4711"])
      expect(NEUTRAL_NAME_WORDS as readonly string[]).toContain(suggestedNameStem(name));
  });

  test("every stem gives free names, also when shortening a long name leaves a refused word", () => {
    const requested = [
      ...LEGITIMATE,
      ...NEUTRAL_NAME_WORDS,
      ...PLATFORM_SPELLINGS,
      ...[...PROTOCOL_TERMS, ...ROLE_WORDS, ...AUTHORITY_WORDS, ...PROFANE_PARTS],
      "a".repeat(32),
      `operator-${"x".repeat(23)}`,
      `lemma-mod-${"x".repeat(22)}`,
      `sto-a${"x".repeat(27)}`,
    ];
    for (const name of requested) {
      const stem = suggestedNameStem(name);
      expect(stem.length, name).toBeLessThanOrEqual(24);
      for (const number of [2, 10, 9_999]) {
        const offered = `${stem}-${number}`;
        expect(FellowNameSchema.safeParse(offered).success, offered).toBe(true);
        expect(fellowNameRefusal(offered), offered).toBeUndefined();
      }
    }
  });

  test("the rule refuses at most two numbers after one stem", () => {
    // The store fetches eight spare candidates. Only a word whose ending can be
    // written in digits can refuse `<stem>-<n>`: `sto-4` reads as `stoa`.
    const digits: Record<string, string> = { a: "4", b: "8", e: "3", g: "9", i: "1", l: "1" };
    Object.assign(digits, { o: "0", s: "5", t: "7" });
    const refused = new Map<string, Set<string>>([["gpt-5", new Set(["6"])]]);
    for (const word of PLATFORM_SPELLINGS)
      for (let at = word.length - 1; at > 0 && digits[word[at] ?? ""] !== undefined; at -= 1) {
        const number = [...word.slice(at)].map((letter) => digits[letter]).join("");
        if (number.startsWith("0") || number.length > 4) continue;
        const stem = word.slice(0, at);
        refused.set(stem, (refused.get(stem) ?? new Set()).add(number));
      }
    expect(refused.get("sto")).toEqual(new Set(["4"]));
    expect(fellowNameRefusal("sto-4")).toBe("NAME_RESERVED");
    expect(Math.max(...[...refused.values()].map((numbers) => numbers.size))).toBeLessThanOrEqual(
      2,
    );
  });
});
