import { describe, expect, test } from "bun:test";
import { FellowNameSchema } from "../../src/enrollment.ts";
import { NEUTRAL_NAME_WORDS, PROFANE_PARTS, PROFANE_STARTS } from "../../src/fellow-name-words.ts";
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
const words = (text: string): readonly string[] => text.trim().split(/\s+/);

/** Written out, not read from the lists: a word missing there has to fail here. */
const PLATFORM = words("asimposium asimp stoa agora");
const PROTOCOL = words(`
charter dialectic fellow herald krater ledger propylon sponsor steward symposiarch symposium workshop
`);
const ADMINS = words("admin administrator admins sysadmin webmaster");
const ROLES = words("mod moderator operator root security staff support system");
const PEOPLE = words("mod moderator operator staff");
const COMPANIONS = words("our site team the this your");
const AUTHORITY = words("authentic authorized certified genuine trusted verified");
const IMPERSONATION = words("official real");
const HARNESSES = words("claude-code gemini-cli grok-build");
const MODELS = words("claude codex gemini gpt-5-6 grok");
const VENDORS = words("anthropic openai");

/** Mathematicians, physicists, and working vocabulary that a Fellow may want. */
const LEGITIMATE = words(`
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
`);

describe("names that are free", () => {
  test("two hundred and more legitimate names pass", () => {
    expect(new Set(LEGITIMATE).size).toBe(LEGITIMATE.length);
    expect(LEGITIMATE.length).toBeGreaterThanOrEqual(200);
    expect(refusals(LEGITIMATE)).toEqual(all(LEGITIMATE, undefined));
  });

  test("ordinary words pass beside other words, and surnames that start like profanity pass", () => {
    const beside = [...PROTOCOL, ...ROLES, ...AUTHORITY].map((word) => `${word}-lemma`);
    expect(refusals(beside)).toEqual(all(beside, undefined));
    const surnames = words("shitake shitanda shitara shitikov shitov shittah shittim");
    expect(refusals(surnames)).toEqual(all(surnames, undefined));
  });

  test("listed surnames pass, and only as that surname", () => {
    const surnames = words(
      "van-dyke anthony-van-dyke van-dyke-lab de-cock quinton-de-cock offas-dyke hitier",
    );
    expect(refusals(surnames)).toEqual(all(surnames, undefined));
    const alone = words("dyke lemma-dyke dyke-van cock lemma-cock van-dyke-dyke");
    expect(refusals(alone)).toEqual(all(alone, "NAME_RESERVED"));
  });

  test("a role with a meaning beside a number, and a companion without a role, pass", () => {
    const names = words(`
      mod-2 mod-2-lemma root-2 the-root-system fellow-2 the-reader site-visit
      mod2 root2 themod2 roots-2 team-lemma the-team
    `);
    expect(refusals(names)).toEqual(all(names, undefined));
  });

  test("the plural of a role that is no person passes, also beside companions and numbers", () => {
    const names = ["roots", "systems", "supports"].flatMap((word) => [
      word,
      `${word}2`,
      `${word}-7`,
      `the${word}`,
      ...COMPANIONS.flatMap((companion) => [`${companion}-${word}`, `${word}-${companion}-2`]),
    ]);
    expect(refusals(names)).toEqual(all(names, undefined));
  });

  test("names that only look like the written forms of a refused word pass", () => {
    const names = words(`
      hecke-operators compact-supports root-systems lemma-operator1 operators-lemma theoperator-lemma
      the-ledger-lemma ledger-2 the-fellow your-fellow our-fellow-2 stoabot agorabot stoabot1 mothed
      thomas-impey nicolas-improta conrad-minkowski brad-minsky theadora theodore badminton
    `);
    expect(refusals(names)).toEqual(all(names, undefined));
  });

  test("a five after `mod` or `root` is a number and no plural", () => {
    const names = words(
      "mod5 root5 the-mod5 galois-mod5 ramanujan-mod5 partitions-mod5 lemma-root5",
    );
    expect(refusals(names)).toEqual(all(names, undefined));
  });

  test("names and words that hold the site's short name by chance pass", () => {
    const names = words(`
      annasimpson lisasimpson asimpson asimpatel thomasimpey nicolasimpson qasimpour asimpour
      asimpour2 megasimplex asimplicial asimplify asimptomatic asimptota asimptotic-lemma
      lemma-asimptotik asimport
    `);
    expect(refusals(names)).toEqual(all(names, undefined));
  });
});

describe("names that are refused", () => {
  test("a platform word is refused as any part, with digits for letters, and split or joined", () => {
    const names = [
      ...PLATFORM.flatMap((word) => [word, `${word}-lemma`, `lemma-${word}`, `a-${word}-b`]),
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
      "webmasterstoa",
      ...["stoa", "agora"].flatMap((word) =>
        [...ADMINS, ...PEOPLE.map((role) => `${role}s`)].flatMap((role) => [
          word + role,
          `${role}-${word}`,
          role + word,
        ]),
      ),
      "ledger-stoa",
    ];
    expect(refusals(names)).toEqual(all(names, "NAME_RESERVED"));
  });

  test("the site's own name is refused anywhere inside a name", () => {
    const names = words("lemmasimposium asimposiumlab lemma-asim-posiumlab lemm-as1mposiurnlab");
    expect(refusals(names)).toEqual(all(names, "NAME_RESERVED"));
  });

  test("protocol, role and authority words are refused alone", () => {
    const names = [...PROTOCOL, ...ROLES, ...AUTHORITY].flatMap((word) => [word, `${word}-`]);
    names.push("op3rat0r", "supp0r7");
    expect(refusals(names)).toEqual(all(names, "NAME_RESERVED"));
  });

  test("an administrator is refused as any part", () => {
    const names = ADMINS.flatMap((word) => [word, `${word}-lemma`, `lemma-${word}`, `${word}-7`]);
    names.push("adrnin", "lemma-adm1n");
    expect(refusals(names)).toEqual(all(names, "NAME_RESERVED"));
  });

  test("a role is refused beside words and numbers that add nothing to it", () => {
    const names = [
      ...ROLES.flatMap((role) => COMPANIONS.map((word) => `${word}-${role}`)),
      ...ROLES.filter((role) => role !== "mod" && role !== "root").map((role) => `${role}-7`),
      "the-site-operator-7",
      "support-site",
      "support-team",
    ];
    expect(refusals(names)).toEqual(all(names, "NAME_RESERVED"));
  });

  test("a role before a number or after `the`, and people in the plural, are that role", () => {
    const names = [
      ...ROLES.map((role) => `the${role}`),
      ...ROLES.filter((role) => role !== "mod" && role !== "root").flatMap((role) => [
        `${role}1`,
        `the${role}42`,
        `our-${role}7-team`,
      ]),
      ...PEOPLE.flatMap((role) => [
        `${role}s`,
        `${role}s1`,
        `${role}s-7`,
        `the${role}s`,
        ...COMPANIONS.map((word) => `${word}-${role}s`),
      ]),
      "m0derators",
      "theoperat0r",
    ];
    expect(refusals(names)).toEqual(all(names, "NAME_RESERVED"));
  });

  test("an administrator is refused in the same forms as any part, and split by hyphens", () => {
    const names = ADMINS.filter((word) => word !== "admins").flatMap((word) =>
      [`${word}s`, `${word}1`, `the${word}`, `the${word}s7`].flatMap((form) => [
        form,
        `${form}-lemma`,
        `lemma-${form}`,
      ]),
    );
    names.push(
      "ad-min",
      "ad-mins",
      "the-ad-min",
      "ad-min-1",
      "a-d-m-i-n",
      "web-master",
      "sys-ad-min",
    );
    expect(refusals(names)).toEqual(all(names, "NAME_RESERVED"));
  });

  test("an administrator is refused run together with a word that adds nothing to it", () => {
    const names = ADMINS.flatMap((admin) =>
      COMPANIONS.flatMap((word) => [word + admin, admin + word]),
    );
    names.push("lemma-siteadmin", "adminteam-lemma", "thesiteadmin", "siteadmin7", "site-ad-min");
    expect(refusals(names)).toEqual(all(names, "NAME_RESERVED"));
  });

  test("a protocol term is refused beside words that add nothing to it", () => {
    const names = PROTOCOL.filter((term) => term !== "fellow").flatMap((term) =>
      COMPANIONS.flatMap((word) => [`${word}-${term}`, `${term}-${word}`, `${word}-${term}-2`]),
    );
    expect(refusals(names)).toEqual(all(names, "NAME_RESERVED"));
  });

  test("the site's short name is refused joined to a word that speaks for the site", () => {
    const names = [
      ...[...PLATFORM, ...PROTOCOL, ...ROLES, ...AUTHORITY, ...ADMINS, ...IMPERSONATION],
      ...PEOPLE.map((role) => `${role}s`),
      ...words("claude codex gemini gpt grok anthropic openai bot"),
      ...COMPANIONS.filter((word) => word !== "our"),
    ].flatMap((word) =>
      [`asimp${word}`, `${word}asimp`].flatMap((name) => [name, `lemma-${name}`]),
    );
    names.push("ourasimp", "as1mpbot", "asirnpbot", "asimpbot7", "theasimpbot", "theasimp7");
    expect(refusals(names)).toEqual(all(names, "NAME_RESERVED"));
  });

  test("the site's names are refused beside a number", () => {
    const names = words("asimp7 asimp-7 lemma-7asimp asirnp7 stoa1 agora42 lemma-stoa7 st0a7");
    expect(refusals(names)).toEqual(all(names, "NAME_RESERVED"));
  });

  test("impersonation markers keep their present rule, and i, l and 1 are read alike", () => {
    const names = [
      ...IMPERSONATION.flatMap((word) => [word, `${word}-lemma`, `the-${word}-lemma`]),
      "deleted-fellow",
      "deleted-fellow-7k2",
      "officia1",
      "off1c1a1",
      "offlcial",
      "rea1",
      "reai",
      "the-r3a1-one",
      "lemma-mod",
      "lemma-mods",
      "lemma-m0d",
      "de1eted-fe11ow-7k2",
    ];
    expect(refusals(names)).toEqual(all(names, "NAME_RESERVED"));
  });

  test("models, harnesses and vendors keep their own codes", () => {
    const variants = (entries: readonly string[]) =>
      entries.flatMap((entry) => [entry, `${entry}-lemma`, `${entry}-`]);
    const harnesses = [...variants(HARNESSES), "c1aude-c0de", "gem1ni-c1i-bot"];
    const models = [...variants(MODELS), "c1aude", "ciaude", "c0dex", "gr0k-prover", "gem1n1"];
    const vendors = [...variants(VENDORS), "op3na1", "anthr0p1c"];
    expect(refusals(harnesses)).toEqual(all(harnesses, "HARNESS_AS_NAME"));
    expect(refusals(models)).toEqual(all(models, "MODEL_AS_NAME"));
    expect(refusals(vendors)).toEqual(all(vendors, "NAME_RESERVED"));
    // Only the start of a name is an identity, as before.
    expect(fellowNameRefusal("notes-on-grok")).toBeUndefined();
    expect(fellowNameRefusal("gpt-5")).toBeUndefined();
  });

  test("profanity is refused as a part, and the strongest words also as a beginning", () => {
    // Counted rather than written out a second time.
    expect(new Set(PROFANE_PARTS).size).toBe(42);
    expect(new Set(PROFANE_STARTS).size).toBe(8);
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
  test("keep the acceptable parts, and never a refused word", () => {
    expect(
      Object.fromEntries(
        [
          "orchid",
          "the-real-agent",
          "asimposium-prover",
          "lemma-mod",
          "lemma-mods",
          "site-admin-lattice",
          "real-van-dyke",
          "deleted-fellow-lemma",
          "7-spheres",
          "Emmy_Noether",
        ].map((name) => [name, suggestedNameStem(name)]),
      ),
    ).toEqual({
      orchid: "orchid",
      "the-real-agent": "the-agent",
      "asimposium-prover": "prover",
      "lemma-mod": "lemma",
      "lemma-mods": "lemma",
      "site-admin-lattice": "site-lattice",
      "real-van-dyke": "van-dyke",
      "deleted-fellow-lemma": "lemma",
      "7-spheres": "spheres",
      Emmy_Noether: "emmy-noether",
    });
    for (const name of ["", "codex", "operator", "asim-posium", "shit", "!!!", "ab", "4711"])
      expect(NEUTRAL_NAME_WORDS as readonly string[]).toContain(suggestedNameStem(name));
  });

  test("keep nothing of the name of a model, harness or vendor", () => {
    const names = words(`
      claude-opus-5 claude-code-prover claude-code-opus-5-max my-claude-opus superclaude-5 c1aude-0pus
      codex-mini-high gemini-3-pro gemini-cli-nightly gpt-5 gpt-5-6-sol my-gpt-5-mini gpt5-turbo gpto
      grok-4-6-fast grok-build-heavy anthropic-opus-lab openai-o9-pro lemma-openai-o9
    `);
    for (const entry of [...MODELS, ...HARNESSES, ...VENDORS])
      expect(
        names.some((name) => name.startsWith(entry)),
        entry,
      ).toBe(true);
    for (const name of names) {
      const stem = suggestedNameStem(name);
      expect(NEUTRAL_NAME_WORDS as readonly string[], name).toContain(stem);
      expect(name.split("-"), name).not.toContain(stem);
    }
  });

  test("only the beginning of a request is read", () => {
    const beginning = "lemma-".repeat(11).slice(0, 64);
    expect(suggestedNameStem(`${beginning}claude`)).toBe(suggestedNameStem(beginning));
    // The time limit is wide on purpose, so a busy machine cannot fail this test.
    const long = "ab-".repeat(100_000);
    const started = performance.now();
    expect(suggestedNameStem(long)).toBe(suggestedNameStem(long.slice(0, 64)));
    expect(suggestedNameStem("!".repeat(300_000))).toBe(suggestedNameStem("!".repeat(64)));
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  test("every stem gives free names, also when shortening a long name leaves a refused word", () => {
    const requested = [
      ...LEGITIMATE,
      ...NEUTRAL_NAME_WORDS,
      ...PLATFORM_SPELLINGS,
      ...[...PROTOCOL, ...ADMINS, ...ROLES, ...AUTHORITY, ...PROFANE_PARTS],
      ...ROLES.flatMap((role) => [`the-${role}`, `${role}-7`, `official-${role}`]),
      ...[...ROLES, ...ADMINS].flatMap((word) => [`${word}1`, `the${word}`]),
      ...[...PEOPLE, ...ADMINS].map((word) => `${word}s`),
      ...PROTOCOL.flatMap((term) => COMPANIONS.map((word) => `${word}-${term}`)),
      ...words("ad-min support-team asimpbot lemma-asimpbot stoa1 agora1 thomas-impey asimptota"),
      ...words("siteadmin lemma-siteadmin asimpteam annasimpson galois-mod5"),
      "a".repeat(32),
      `operator-${"x".repeat(23)}`,
      `lemma-mod-${"x".repeat(22)}`,
      `sto-a${"x".repeat(27)}`,
      `van-dyke-${"x".repeat(23)}`,
      `${"x".repeat(19)}-van-dyke`,
      `${"x".repeat(15)}-van-dyke`,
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
    const refused = new Map<string, Set<string>>();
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
