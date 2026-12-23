"""Local, fixed seed exercises. Never evaluate submitted programs or import from the ledger."""

import hashlib
import importlib.util
import json
import re
import subprocess
import sys
import tarfile
from fractions import Fraction
from functools import lru_cache
from itertools import permutations
from math import comb
from pathlib import Path


ROOT = Path(__file__).resolve().parent
ARCHIVE = "7a28eb2a9774d00c7bc92411c19a89209d5da7c4c9a9e227be8330a23a25b91f"
SOURCES = "8d04a836f962fec5513b9bdaa9e0ad783b1a8eb671899418e3f9496e7b0181b1"
TOLERANCE = Fraction(1, 10**30)


def require(condition, category):
    if not condition:
        raise ValueError(category)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def digest(value):
    return sha(json.dumps(value, sort_keys=True, separators=(",", ":")).encode())


def tree_digest(files):
    hasher = hashlib.sha256()
    for name, data in sorted(files):
        hasher.update(name.encode() + b"\0" + hashlib.sha256(data).digest())
    return hasher.hexdigest()


def verify_archive(path):
    require(sha(path.read_bytes()) == ARCHIVE, "archive digest")
    prefix = "mpmath-1.3.0/mpmath/"
    with tarfile.open(path) as archive:
        data = tree_digest(
            (m.name[len(prefix):], archive.extractfile(m).read())
            for m in archive.getmembers()
            if m.isfile() and m.name.startswith(prefix)
            and m.name.endswith(".py") and "/tests/" not in m.name
        )
    require(data == SOURCES, "source digest")


def verify_install():
    spec = importlib.util.find_spec("mpmath")
    if not spec or not spec.origin:
        raise SystemExit(78)
    root = Path(spec.origin).parent
    data = tree_digest(
        (p.relative_to(root).as_posix(), p.read_bytes())
        for p in root.rglob("*.py") if "tests" not in p.relative_to(root).parts
    )
    require(data == SOURCES, "local mpmath sources differ from pinned distribution")


def root_bracket():
    # On (0, 5/2], J0' = -J1 < 0. In J1 the first negative term is at
    # most 25/32 of the first positive one, and later terms decrease.
    # Consecutive partial sums of J0 after k=1 bound its exact value.
    def sign(x):
        term = total = Fraction(1)
        for k in range(1, 81):
            term *= -(x * x) / (4 * k * k)
            previous, total = total, total + term
            if k >= 2 and previous * total > 0:
                return 1 if total > 0 else -1
        raise ValueError("indeterminate bracket")

    low, high = Fraction(2), Fraction(5, 2)
    require(sign(low) > 0 and sign(high) < 0, "root bracket")
    for _ in range(115):
        mid = (low + high) / 2
        if sign(mid) > 0:
            low = mid
        else:
            high = mid
    return low, high


def validate_root(value, target):
    require(re.fullmatch(r"2\.[0-9]{79}", value), "reported precision")
    x = Fraction(value)
    require(abs(x - Fraction(target)) <= TOLERANCE, "decimal tolerance")
    low, high = root_bracket()
    require(max(abs(x - low), abs(x - high)) <= TOLERANCE, "first root")


def check_root_binding(key):
    require(key.get("function") == "J_0" and key.get("zero") == "j_{0,1}"
            and key.get("tool_artifact", {}).get("sha256") == ARCHIVE
            and key.get("precision_digits") == 80 and key.get("absolute_error_limit") == "1e-30",
            "root input or tool binding")


def compute_root():
    verify_install()
    import mpmath

    require(mpmath.__version__ == "1.3.0" and mpmath.libmp.BACKEND == "python", "tool")
    with mpmath.workdps(80):
        return mpmath.nstr(mpmath.besseljzero(0, 1), 80, strip_zeros=False)


def construct_graph():
    # Two five-cycles (one traversed by steps of two) and five spokes.
    pairs = []
    for i in range(5):
        pairs.extend([[i, (i + 1) % 5], [i, i + 5], [i + 5, 5 + (i + 2) % 5]])
    return sorted(sorted(pair) for pair in pairs)


def has_cycle(n, edges, floor):
    require(type(floor) is int and floor == 10, "missing graph detection floor")
    require(type(n) is int and 4 <= n <= floor and len(edges) * 2 == 3 * n, "domain")
    neighbors = [set() for _ in range(n)]
    for a, b in edges:
        require(type(a) is int and type(b) is int and 0 <= a < b < n, "edge")
        require(b not in neighbors[a], "parallel edge")
        neighbors[a].add(b)
        neighbors[b].add(a)
    require(edges == sorted(edges), "edge order")
    require(all(len(row) == 3 for row in neighbors), "degree")
    reached = {0}
    for _ in range(n):
        reached |= set().union(*(neighbors[v] for v in reached))
    require(len(reached) == n, "disconnected")

    # Every Hamiltonian cycle includes 0. Enumerate all simple paths from 0
    # until one closes after visiting every vertex, or the search is exhausted.
    def walk(v, seen):
        if len(seen) == n:
            return 0 in neighbors[v]
        return any(walk(w, seen | {w}) for w in neighbors[v] - seen)

    return walk(0, {0})


@lru_cache(None)
def count_degree_sequences(ones, twos, threes):
    # Count completions without building any adjacency lists. Fix a vertex of
    # highest outstanding degree. Its neighbours come from three degree classes.
    if not (ones or twos or threes):
        return 1
    d = 3 if threes else 2 if twos else 1
    ones -= d == 1
    twos -= d == 2
    threes -= d == 3
    total = 0
    for i in range(min(d, ones) + 1):
        for j in range(min(d - i, twos) + 1):
            k = d - i - j
            if k <= threes:
                ways = comb(ones, i) * comb(twos, j) * comb(threes, k)
                total += ways * count_degree_sequences(ones - i + j, twos - j + k, threes - k)
    return total


def check_census(report):
    require(report["matches"] == 1, "constructed witness missing or repeated")
    orders = [r["vertices"] for r in report["counts"]]
    require(orders[-1:] == [10], "witness order missing")
    # Without every smaller order the witness still stands, but not that it is a smallest one.
    require(orders == [4, 6, 8, 10], "minimality unsupported")
    connected = {}
    for row in report["counts"]:
        n = row["vertices"]
        total = count_degree_sequences(0, 0, n)
        # Remove graphs whose component containing label 0 is a proper subset.
        connected[n] = total - sum(
            comb(n - 1, k - 1) * value * count_degree_sequences(0, 0, n - k)
            for k, value in connected.items()
        )
        require(row["generated"] == total and row["connected"] == connected[n], "incomplete census")
        require(0 <= row["withoutCycle"] <= connected[n], "cycle count")
        if row["withoutCycle"]:
            require(not has_cycle(n, row["firstWitness"], 10), "spurious counterexample")
    require(report["counts"][-1]["withoutCycle"] > 0, "missing counterexample")


def controls():
    def reject(category, fn, *args):
        try:
            fn(*args)
        except ValueError as error:
            require(str(error) == category, f"refused as {error}, not as {category}")
            return
        raise ValueError(f"accepted despite {category}")

    k4 = [[a, b] for a in range(4) for b in range(a + 1, 4)]
    require(has_cycle(4, k4, 10), "known cycle missed")
    reject("disconnected", has_cycle, 8, k4 + [[a + 4, b + 4] for a, b in k4], 10)
    reject("missing graph detection floor", has_cycle, 4, k4, None)
    reject("edge order", has_cycle, 4, k4[::-1], 10)
    reject("edge", has_cycle, 4, [[0, 0]] + k4[1:], 10)
    reject("parallel edge", has_cycle, 4, [k4[1]] + k4[1:], 10)
    reject("domain", has_cycle, 12, construct_graph(), 10)
    require(not has_cycle(10, construct_graph(), 10), "witness has a cycle")
    # Fix the first vertex and choose one of the two traversal directions.
    # This deliberately does no adjacency pruning while generating orders.
    def circular_orders(graph):
        arcs = {(a, b) for a, b in graph} | {(b, a) for a, b in graph}
        checked = cycles = 0
        for order in permutations(range(1, 10)):
            if order[0] > order[-1]:
                continue
            checked += 1
            cycles += all(pair in arcs for pair in zip((0,) + order, order + (0,)))
        require(checked == 181440, "missing undirected order")
        return cycles

    edges = construct_graph()
    changed = sorted([e for e in edges if e not in ([0, 1], [2, 3])] + [[0, 2], [1, 3]])
    for sample, count in [(edges, 0), (changed, 6)]:
        relabeled = sorted([9 - b, 9 - a] for a, b in sample)
        for graph in [sample, relabeled]:
            require(has_cycle(10, graph, 10) == (count > 0), "switched graph")
            require(circular_orders(graph) == count, "cycle count or relabeling")
    require(count_degree_sequences(0, 0, 4) == 1, "K4 count")
    cube = sorted([a, a | bit] for a in range(8) for bit in (1, 2, 4) if not a & bit)

    def census(changes=None, orders=(4, 6, 8, 10), matches=1):
        rows = {4: (1, 1, 0), 6: (70, 70, 0), 8: (19355, 19320, 0),
                10: (11180820, 11166120, 143640)}
        rows = {n: dict(zip(("generated", "connected", "withoutCycle"), row), vertices=n,
                        firstWitness=edges if n == 10 else cube) for n, row in rows.items()}
        for (n, name), value in (changes or {}).items():
            rows[n][name] = value
        return {"counts": [rows[n] for n in orders], "matches": matches}

    check_census(census())
    for n, row in {row["vertices"]: row for row in census()["counts"]}.items():
        for name in ("generated", "connected"):
            for change in (-1, 1):
                reject("incomplete census", check_census, census({(n, name): row[name] + change}))
        if n < 10:
            orders = [order for order in (4, 6, 8, 10) if order != n]
            reject("minimality unsupported", check_census, census(orders=orders))
    reject("minimality unsupported", check_census, census(orders=[10]))
    reject("witness order missing", check_census, census(orders=[4, 6, 8]))
    reject("witness order missing", check_census, census(orders=[]))
    reject("spurious counterexample", check_census, census({(8, "withoutCycle"): 1}))
    reject("missing counterexample", check_census, census({(10, "withoutCycle"): 0}))
    reject("cycle count", check_census, census({(10, "withoutCycle"): 11166121}))
    for matches in (0, 2):
        reject("constructed witness missing or repeated", check_census, census(matches=matches))
    value = "2.404825557695772768621631879326" + "0" * 49
    target = "2.404825557695772768621631879325"
    validate_root(value, target)
    reject("decimal tolerance", validate_root, value, "2.404825557695772768621631879324999999")
    reject("first root", validate_root, "2." + "0" * 79, "2")
    # The same number, written with one digit less and one digit more.
    for precision in (value[:-1], value + "0", "2.4"):
        reject("reported precision", validate_root, precision, target)
    key = json.loads((ROOT / "oracles.json").read_text())["oracles"][1]["data"]
    check_root_binding(key)
    for change in [dict(zero="j_{0,2}"), dict(function="J_1"), dict(tool_artifact={}),
                   dict(precision_digits=79), dict(absolute_error_limit="1e-29")]:
        reject("root input or tool binding", check_root_binding, {**key, **change})


def run(mode):
    dossier = json.loads((ROOT / "manifest.json").read_text())["dossiers"][1 if mode == "root" else 2]
    statement = sha(dossier["statement"].encode())
    if mode == "root":
        parameters = dict(order=0, index=1, digits=80, tolerance="1e-30",
                          archive_sha256=ARCHIVE, source_sha256=SOURCES)
        result = dict(decimal=compute_root())
    else:
        program = ROOT / "cubic.mjs"
        parameters = dict(domain="connected simple labeled cubic graphs", max_vertices=10,
                          coverage="all labeled candidates", census_sha256=sha(program.read_bytes()))
        edges = construct_graph()
        result = dict(vertices=10, edges=edges, hamiltonian=has_cycle(10, edges, 10))
        census = json.loads(subprocess.check_output(
            ["node", str(program)], input=json.dumps(edges).encode(), timeout=180,
        ))
        check_census(census)
        result["census"] = census
    # The answer key is opened only after independently constructing the output.
    oracles = json.loads((ROOT / "oracles.json").read_text())["oracles"]
    key = next(entry["data"] for entry in oracles if entry["id"] == dossier["oracle_id"])
    if mode == "root":
        check_root_binding(key)
        validate_root(result["decimal"], key["decimal"])
    else:
        require(key["vertices"] == 10 and key["edges"] == result["edges"]
                and key["regular_degree"] == 3 and key["is_simple"] is True
                and key["is_connected"] is True and key["has_hamiltonian_cycle"] is False
                and result["hamiltonian"] is False, "graph binding")
    return dict(statement_sha256=statement, parameters=parameters,
                evaluator_sha256=sha(Path(__file__).read_bytes()),
                input_sha256=digest([statement, parameters]), output_sha256=digest(result),
                result=result)


if __name__ == "__main__":
    command = sys.argv[1]
    if command == "controls":
        controls()
    elif command == "archive":
        verify_archive(Path(sys.argv[2]))
    elif command == "preflight":
        verify_install()
    elif command in {"root", "graph"}:
        print(json.dumps(run(command), separators=(",", ":")))
    else:
        raise SystemExit(2)
