"""Spike: LOD assignment for line networks done in DuckDB SQL.

Everything per-feature happens in SQL - quantizing, the Hilbert key (lindel), the
stroke graph, the byte-budget cut and the gestalt cut. Python only drives the
iterative steps (matching rounds and connected components) and reads the result.

Tables, all on one connection:

    f        one row per source feature: fid, class, npoints, len (grid units),
             renderable, hilbert, and the quantized end vertices
    pairs    candidate continuations at shared nodes, both directions, by end id
    matched  accepted continuations (end id pairs), the stroke graph's edges
    stroke   fid -> sid (smallest fid in the stroke)
    lv_whole fid -> level, whole strokes cut at the byte ladder
    lv_gest  fid -> level, gestalt cut (see `gestalt_levels`)

This is a spike, not a module: no streaming, no tests, one connection.
"""
import math
import time

from co_geoparquet.io.duckdb import connect
from co_geoparquet.io.reader import MERCATOR_WORLD_M

SCALE = 2**31 - 1
LEVEL_BYTES = 2 * 2**20
RATIO = 4
N_LEVELS = 4                       # budgeted levels; level N_LEVELS is the remainder
BYTES_PER_VERTEX = 16
MAX_DEFLECTION = 45.0

MACROS = f"""
CREATE OR REPLACE MACRO qx(lon) AS
    round_even(greatest(least(lon / 360.0 + 0.5, 1.0), 0.0) * {SCALE}, 0)::BIGINT;
CREATE OR REPLACE MACRO qy(lat) AS
    round_even(greatest(least(
        0.5 - ln(tan(pi() / 4 + radians(greatest(least(lat, 85.051129), -85.051129)) / 2))
              / (2 * pi()), 1.0), 0.0) * {SCALE}, 0)::BIGINT;
-- lindel's Hilbert is core/hilbert.py's order-31 curve once the axes are given as [y, x].
CREATE OR REPLACE MACRO hkey(x, y) AS
    hilbert_encode([y::UINTEGER, x::UINTEGER]::UINTEGER[2])::BIGINT;
"""


def open_connection(threads=10, memory_limit="24GB"):
    con = connect(threads=threads, memory_limit=memory_limit, spatial=True)
    con.execute("""
        SET allow_extension_repositories = 'allowed';
        CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm
            WITH PREFIX 'https://duckdb-extensions.query.farm';
        INSTALL lindel FROM query_farm;
        LOAD lindel FROM query_farm;
        INSTALL onager FROM community;
        LOAD onager;
    """)
    con.execute(MACROS)
    return con


def timed(label, fn, timings):
    t = time.perf_counter()
    out = fn()
    timings[label] = time.perf_counter() - t
    return out


# --- 1. features -------------------------------------------------------------------

def load_features(con, src, geom_col="wkb", class_col="class"):
    """One row per feature, in source order, with everything later steps read."""
    src = str(src).replace("'", "''")
    g = "geom"
    merc = f"ST_Transform({g}, 'EPSG:4326', 'EPSG:3857', always_xy := true)"
    n = f"ST_NPoints({g})::INTEGER"
    con.execute(f"""
        CREATE OR REPLACE TABLE f AS
        WITH src AS (
            -- file_row_number, not row_number() OVER (): a window over the scan
            -- serializes the pipeline, and every spatial function after it then runs
            -- on one thread (103 s against 33 s on 63M US segments).
            SELECT file_row_number AS fid, "{class_col}" AS class,
                   ST_GeomFromWKB("{geom_col}") AS {g}
            FROM read_parquet('{src}', file_row_number = true)
        ), m AS (
            SELECT fid, class,
                   coalesce(ST_NPoints({g}), 0) AS npoints,
                   ST_GeometryType({g})::VARCHAR = 'LINESTRING' AS is_line,
                   ST_Length({merc}) * {SCALE / MERCATOR_WORLD_M!r} AS len,
                   qx(ST_XMin({g})) AS x0, qx(ST_XMax({g})) AS x1,
                   qy(ST_YMax({g})) AS y0, qy(ST_YMin({g})) AS y1,
                   qx(ST_X(ST_StartPoint({g})))     AS p0x, qy(ST_Y(ST_StartPoint({g})))     AS p0y,
                   qx(ST_X(ST_PointN({g}, 2)))      AS p1x, qy(ST_Y(ST_PointN({g}, 2)))      AS p1y,
                   qx(ST_X(ST_PointN({g}, {n}-1)))  AS p2x, qy(ST_Y(ST_PointN({g}, {n}-1)))  AS p2y,
                   qx(ST_X(ST_EndPoint({g})))       AS p3x, qy(ST_Y(ST_EndPoint({g})))       AS p3y
            FROM src
        )
        SELECT *,
               npoints >= 2 AND isfinite(len) AS renderable,
               npoints * {BYTES_PER_VERTEX} AS bytes,
               -- bbox centre, the same key feature_builder.py sorts lines by
               hkey((x0 + x1) // 2, (y0 + y1) // 2) AS hilbert
        FROM m
    """)


# --- 2. strokes --------------------------------------------------------------------

def build_pairs(con, max_deflection=MAX_DEFLECTION, same_class=False):
    """Every pair of line ends meeting at a node within `max_deflection` of straight on.

    An end id is fid * 2 + side (0 = first vertex, 1 = last). Stored both ways round so
    "the best partner of end e" is one GROUP BY. `same_class` only pairs ends of the
    same road class, so a motorway never continues into a ramp or a residential street.
    """
    cls = "AND a.class IS NOT DISTINCT FROM b.class" if same_class else ""
    con.execute(f"""
        CREATE OR REPLACE TABLE inc AS
        WITH raw AS (
            SELECT fid, class, fid * 2 AS e, (p0x << 32) | p0y AS node,
                   (p1x - p0x)::DOUBLE AS ux, (p1y - p0y)::DOUBLE AS uy
            FROM f WHERE is_line AND renderable
            UNION ALL
            SELECT fid, class, fid * 2 + 1, (p3x << 32) | p3y,
                   (p2x - p3x)::DOUBLE, (p2y - p3y)::DOUBLE
            FROM f WHERE is_line AND renderable
        )
        SELECT fid, class, e, node,
               ux / sqrt(ux * ux + uy * uy) AS ux, uy / sqrt(ux * ux + uy * uy) AS uy,
               -- lod.build_strokes' enumeration order, so ties break the same way:
               -- ends at a node in (side, fid) order, nodes by degree then node value
               row_number() OVER (PARTITION BY node ORDER BY e % 2, fid) - 1 AS pos,
               count(*) OVER (PARTITION BY node) AS deg
        FROM raw WHERE sqrt(ux * ux + uy * uy) > 0;

        CREATE OR REPLACE TABLE pairs AS
        WITH p AS (
            SELECT a.e AS e, b.e AS o,
                   180 - degrees(acos(greatest(least(a.ux * b.ux + a.uy * b.uy, 1.0), -1.0)))
                       AS defl,
                   a.deg, a.node, least(a.pos, b.pos) AS pi, greatest(a.pos, b.pos) AS pj
            FROM inc a JOIN inc b ON a.node = b.node AND a.fid <> b.fid {cls}
        )
        SELECT e, o, defl, (defl, deg, node, pi, pj) AS k
        FROM p WHERE defl <= {max_deflection};
    """)


def match_ends(con, max_rounds=100):
    """Greedy best-first matching at every node, as rounds of mutual-best pairs.

    With distinct scores, repeatedly accepting every pair that is each end's best
    remaining partner is the same matching as accepting pairs globally best first
    (lod.build_strokes' loop): the globally best remaining pair is always mutual-best,
    and accepting a mutual-best pair never takes an end another accepted pair wanted.
    A pair's key `k` is the same from both of its ends and totally orders the pairs the
    way lod.build_strokes' stable sort does, so ties break identically too.
    """
    con.execute("CREATE OR REPLACE TABLE matched (e BIGINT, o BIGINT)")
    # `avail` shrinks every round: pairs touching a just-matched end leave it, so later
    # rounds only see the few contested high-degree nodes, not all 56M US pairs again.
    con.execute("CREATE OR REPLACE TEMP TABLE avail AS SELECT e, o, k FROM pairs")
    for r in range(max_rounds):
        con.execute("""
            CREATE OR REPLACE TEMP TABLE best AS
            SELECT e, arg_min(o, k) AS o FROM avail GROUP BY e;
            CREATE OR REPLACE TEMP TABLE new AS
            SELECT b1.e, b1.o FROM best b1 JOIN best b2 ON b1.o = b2.e AND b2.o = b1.e
            WHERE b1.e < b1.o;
        """)
        added = con.sql("SELECT count(*) FROM new").fetchall()[0][0]
        if not added:
            return r
        con.execute("""
            INSERT INTO matched SELECT e, o FROM new;
            CREATE OR REPLACE TEMP TABLE taken AS
                SELECT e FROM new UNION ALL SELECT o FROM new;
            CREATE OR REPLACE TEMP TABLE avail AS
                SELECT a.* FROM avail a
                ANTI JOIN taken t1 ON a.e = t1.e
                ANTI JOIN taken t2 ON a.o = t2.e;
        """)
    raise RuntimeError("matching did not converge")


#: "onager" (the community graph extension, union-find in one call) or "sql" (the
#: label-propagation loop below, no extension, ~30x slower on LA's long strokes).
COMPONENTS = "onager"


def components(con, nodes_sql, edges_sql, out, max_iters=200):
    """Connected components. `nodes_sql` yields `id`, `edges_sql` yields `u, v` (either
    direction). Writes `out(id, l)` with `l` the smallest id in the component."""
    if COMPONENTS == "onager":
        return components_onager(con, nodes_sql, edges_sql, out)
    return components_sql(con, nodes_sql, edges_sql, out, max_iters)


def components_onager(con, nodes_sql, edges_sql, out):
    """onager_cmm_components returns an arbitrary component id for every node that has
    an edge; the min id per component and a self label for isolated nodes are ours."""
    con.execute(f"CREATE OR REPLACE TEMP TABLE _e AS {edges_sql}")
    if con.sql("SELECT count(*) FROM _e").fetchall()[0][0]:
        # GROUP BY + join, not min() OVER (PARTITION BY component): the window took
        # 54 s on 25.8M US stroke edges, more than onager itself (63 s).
        con.execute("""
            CREATE OR REPLACE TEMP TABLE _raw AS
            SELECT node_id AS id, component
            FROM onager_cmm_components((SELECT u AS src, v AS dst FROM _e));
            CREATE OR REPLACE TEMP TABLE _c AS
            SELECT r.id, m.l FROM _raw r
            JOIN (SELECT component, min(id) AS l FROM _raw GROUP BY component) m
            USING (component);
        """)
    else:
        con.execute("CREATE OR REPLACE TEMP TABLE _c (id BIGINT, l BIGINT)")
    con.execute(f"""
        CREATE OR REPLACE TABLE {out} AS
        SELECT n.id, coalesce(_c.l, n.id) AS l FROM ({nodes_sql}) n LEFT JOIN _c USING (id)
    """)
    return 1


def components_sql(con, nodes_sql, edges_sql, out, max_iters=200):
    """Connected components by min-label propagation with pointer jumping."""
    con.execute(f"""
        CREATE OR REPLACE TEMP TABLE _e AS
        SELECT u, v FROM ({edges_sql}) UNION ALL SELECT v, u FROM ({edges_sql});
        CREATE OR REPLACE TABLE {out} AS SELECT id, id AS l FROM ({nodes_sql});
    """)
    for i in range(max_iters):
        con.execute(f"""
            CREATE OR REPLACE TEMP TABLE _hook AS
            SELECT n.id, least(n.l, coalesce(min(m.l), n.l)) AS l
            FROM {out} n LEFT JOIN _e ON _e.u = n.id LEFT JOIN {out} m ON m.id = _e.v
            GROUP BY n.id, n.l;
            CREATE OR REPLACE TEMP TABLE _jump AS
            SELECT a.id, b.l FROM _hook a JOIN _hook b ON b.id = a.l;
        """)
        changed = con.sql(f"""
            SELECT count(*) FROM _jump j JOIN {out} o USING (id) WHERE j.l <> o.l
        """).fetchall()[0][0]
        con.execute(f"CREATE OR REPLACE TABLE {out} AS SELECT * FROM _jump")
        if not changed:
            return i
    raise RuntimeError("components did not converge")


def build_strokes(con, same_class=False):
    build_pairs(con, same_class=same_class)
    rounds = match_ends(con)
    con.execute("""
        CREATE OR REPLACE TABLE seg_edge AS
        SELECT e // 2 AS u, o // 2 AS v FROM matched;
    """)
    iters = components(con, "SELECT fid AS id FROM f", "SELECT u, v FROM seg_edge", "lab")
    con.execute("CREATE OR REPLACE TABLE stroke AS SELECT id AS fid, l AS sid FROM lab")
    return rounds, iters


# --- 3. the byte-budget cut ----------------------------------------------------------

def fit_ladder(con):
    """Grow the ladder until a budget covers the dataset, as Ladder.point_targets does.

    The fixed ladder stops at four budgets (128 MiB cumulative) and puts everything else
    in one remainder level: 8.4 GB of it on the contiguous US. Here level n's budget is
    LEVEL_BYTES * RATIO**n, and rungs are added until one holds every renderable byte,
    so the remainder level is empty. Sets the module's N_LEVELS; returns it.
    """
    global N_LEVELS
    total = con.sql("SELECT coalesce(sum(bytes), 0) FROM f WHERE renderable").fetchall()[0][0]
    n = 1
    while LEVEL_BYTES * RATIO ** (n - 1) < total:
        n += 1
    N_LEVELS = n
    return n


def budget_case(spent_col):
    """`searchsorted(budgets, spent, side='right')`, capped at N_LEVELS, as SQL."""
    terms = " + ".join(f"({spent_col} >= {LEVEL_BYTES * RATIO ** L})::INT"
                       for L in range(N_LEVELS))
    return f"least({terms}, {N_LEVELS})"


def whole_stroke_levels(con, class_order=None):
    """Whole strokes, longest first, cut at cumulative byte budgets (= StrokeSelector).

    The overshoot of each level is at most one stroke and goes to the coarse side,
    because a stroke is compared with what was spent BEFORE it.

    `class_order` (coarsest first) puts class ahead of length: a stroke ranks by the
    best class among its segments, then by length. Unlisted classes rank last.
    """
    if class_order:
        values = ", ".join(f"('{c}', {i})" for i, c in enumerate(class_order))
        con.execute(f"CREATE OR REPLACE TEMP TABLE class_rank AS "
                    f"SELECT * FROM (VALUES {values}) t(class, r)")
        rank = f"min(coalesce(cr.r, {len(class_order)}))"
        join = "LEFT JOIN class_rank cr USING (class)"
    else:
        rank, join = "0", ""
    con.execute(f"""
        CREATE OR REPLACE TABLE s AS
        SELECT sid, {rank} AS srank, sum(len) AS slen, sum(bytes) AS sbytes
        FROM f JOIN stroke USING (fid) {join} WHERE renderable GROUP BY sid;

        CREATE OR REPLACE TABLE s_lv AS
        SELECT sid, slen,
               {budget_case('coalesce(sum(sbytes) OVER (ORDER BY srank, slen DESC, sid '
                            'ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)')}
                   AS slevel
        FROM s;

        CREATE OR REPLACE TABLE lv_whole AS
        SELECT fid, CASE WHEN renderable THEN slevel ELSE 255 END AS level
        FROM f JOIN stroke USING (fid) LEFT JOIN s_lv USING (sid);
    """)


# --- 4. the gestalt cut ---------------------------------------------------------------

def level_resolution(con, view_px):
    """Grid units per screen pixel at each level.

    Levels are dataset-relative, not web zooms: level 0 is the whole dataset on a
    `view_px`-wide screen, and each level halves the pixel size, because the ladder's
    4x byte step is one zoom step (2x linear, 4x area).
    """
    ext = con.sql("SELECT greatest(max(x1) - min(x0), max(y1) - min(y0)) FROM f "
                  "WHERE renderable").fetchall()[0][0]
    return [ext / view_px / 2 ** L for L in range(N_LEVELS + 1)]


def gestalt_levels(con, *, view_px=1024, min_px=3.0, max_gap_px=6.0, max_iters=50):
    """Strokes as above, but a stroke's short pieces wait for a finer level.

        level(segment) = max(stroke level, the coarsest level where the segment
                             is at least `min_px` pixels long)

    so at coarse levels a long road reads as `____  ____ _____`: the eye closes the
    gaps (good continuation) as long as they stay short. They would not when a stroke
    passes through a run of short pieces - a road through a town cut at every cross
    street. So, level by level from the coarsest, every run of consecutive dropped
    pieces of a visible stroke is measured, and while a run is longer than
    `max_gap_px` its longest piece is promoted to that level.
    """
    res = level_resolution(con, view_px)
    # coarsest L with len / res[L] >= min_px  <=>  2**L >= min_px * res[0] / len
    seg_level = (f"CASE WHEN len <= 0 THEN {N_LEVELS} ELSE "
                 f"least(greatest(ceil(log2({min_px} * {res[0]!r} / len)), 0), {N_LEVELS})"
                 f"::INT END")
    con.execute(f"""
        CREATE OR REPLACE TABLE lv_gest AS
        SELECT fid, sid, slevel, len, bytes,
               CASE WHEN NOT renderable THEN 255
                    ELSE greatest(slevel, {seg_level}) END AS level
        FROM f JOIN stroke USING (fid) LEFT JOIN s_lv USING (sid);
    """)
    promoted = {}
    for L in range(N_LEVELS):
        promoted[L] = 0
        for _ in range(max_iters):
            dropped = (f"SELECT fid AS id FROM lv_gest "
                       f"WHERE slevel <= {L} AND level > {L} AND level <> 255")
            edges = (f"SELECT u, v FROM seg_edge "
                     f"WHERE u IN ({dropped}) AND v IN ({dropped})")
            components(con, dropped, edges, "run")
            con.execute(f"""
                CREATE OR REPLACE TEMP TABLE bad AS
                SELECT r.l, arg_max(g.fid, (g.len, -g.fid)) AS fid
                FROM run r JOIN lv_gest g ON g.fid = r.id
                GROUP BY r.l HAVING sum(g.len) > {max_gap_px * res[L]!r};
            """)
            n = con.sql("SELECT count(*) FROM bad").fetchall()[0][0]
            if not n:
                break
            promoted[L] += n
            con.execute(f"UPDATE lv_gest SET level = {L} WHERE fid IN (SELECT fid FROM bad)")
        else:
            raise RuntimeError(f"gap cap did not converge at level {L}")
    return res, promoted


# --- 5. what each cut costs -----------------------------------------------------------

def level_report(con, table, res):
    """Cumulative, per level: rows, raw geometry bytes, strokes on screen, how much of
    those strokes' length is drawn, and the longest gap inside a drawn stroke."""
    rows = []
    for L in range(N_LEVELS + 1):
        r = con.sql(f"""
            WITH v AS (SELECT t.fid, t.level, f.len, f.bytes, st.sid
                       FROM {table} t JOIN f USING (fid) JOIN stroke st USING (fid)
                       WHERE t.level <> 255),
            on_screen AS (SELECT DISTINCT sid FROM v WHERE level <= {L})
            SELECT count(*) FILTER (WHERE level <= {L}),
                   coalesce(sum(bytes) FILTER (WHERE level <= {L}), 0),
                   (SELECT count(*) FROM on_screen),
                   sum(len) FILTER (WHERE level <= {L})
                       / nullif(sum(len) FILTER (WHERE sid IN (SELECT sid FROM on_screen)), 0)
            FROM v
        """).fetchall()[0]
        dropped = (f"SELECT t.fid AS id FROM {table} t JOIN stroke st USING (fid) "
                   f"WHERE t.level > {L} AND t.level <> 255 AND st.sid IN "
                   f"(SELECT st2.sid FROM {table} t2 JOIN stroke st2 USING (fid) "
                   f"WHERE t2.level <= {L})")
        edges = (f"SELECT u, v FROM seg_edge WHERE u IN ({dropped}) AND v IN ({dropped})")
        components(con, dropped, edges, "gap")
        gap = con.sql("SELECT max(s) FROM (SELECT sum(f.len) AS s FROM gap "
                      "JOIN f ON f.fid = gap.id GROUP BY gap.l)").fetchall()[0][0]
        rows.append({"level": L, "rows": r[0], "bytes": r[1], "strokes": r[2],
                     "drawn": r[3], "max_gap_px": (gap or 0) / res[L]})
    return rows
