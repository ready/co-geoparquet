"""Level-of-detail assignment, in DuckDB SQL.

A level is one uint8 per feature: 0 is the coarsest, what a reader fetches first, and
`NULL_LEVEL` marks a feature nothing should draw. Every rule that decides it lives here,
as SQL over a per-feature table, so no feature's measurements are pulled into Python.

    features_sql   Stage 1: one row per source feature - its quantized bbox centre and
                   extent, vertex count, renderability, the selector's measurement
                   (`lod_input`), and for strokes its end vertices.
    assign         Stage 2: rank, cut at the ladder, apply the overrides; returns the
                   `(feature_index, lod_level, hilbert[, stroke code])` lookup table.
    density_levels Points: nested quadtree grids with a sublinear per-cell quota.

The ladder. Level 0 is sized in BYTES because bytes are what a reader fetches before it
can draw anything: level L's cumulative budget is `level_bytes * ratio**L`, `ratio` 4
because one zoom step quadruples area, and a feature joins the coarsest level whose budget
was not already spent by the features ranked ahead of it - so each level overshoots by at
most one feature, on the coarse side, and level 0 is never empty. `level_bytes=None`
selects the older count ladder instead (cumulative feature counts, `n // ratio**k`).
Points convert the same byte budget to a count, a point being a fixed 16 bytes.

The rankings, coarsest first:

    area    largest `ST_Area` first; NaN last. Lines all tie (area 0): source order.
    class   by position in `class_order`, then longest first; unknown classes skip the
            budget and go to the finest level. The count ladder buckets whole classes.
    stroke  segments chained through junctions by good continuation (the straightest
            pair of ends at a node, within 45 degrees, best pair first), then whole
            strokes ranked by importance - a `vertex_err` code, the tolerance at which
            the stroke is shorter than `MIN_PIXELS` pixels - and length.

The Hilbert key is a SQL macro (`cogp_hilbert`), bit for bit `core/hilbert.py`'s order-31
curve. Stroke building needs one DuckDB community extension, onager, whose connected
components turn the stroke graph's edges into strokes; it is installed on first use.

Every rule reproduces the Python selectors it replaced exactly, ties included; the byte
pins in tests/pinned are what hold it there.
"""
import json

import pyarrow as pa

from .columns import NULL_LEVEL, STROKE_CODE_COLUMN

SCALE = 2**31 - 1
#: Web Mercator world width in metres: the order-31 grid spans exactly this.
MERCATOR_WORLD_M = 40075016.685578488

#: Level 0's cumulative geometry-byte budget. 2 MiB raw lands at 1.6-1.9 MB fetched
#: across the published geometry artifacts (docs/MEASUREMENTS.md section 2).
LEVEL_BYTES = 2 * 2**20
#: The factor between consecutive levels' budgets: one zoom step quadruples area.
LEVEL_RATIO = 4
#: Budgeted levels before the remainder level.
N_LEVELS = 4
#: Raw geometry bytes per vertex - two float64. Measured on-disk size is 0.76-0.79x of
#: this, so a byte budget over-, never under-estimates what a reader fetches.
BYTES_PER_VERTEX = 16
#: A stroke stops mattering once it is shorter than this many pixels.
MIN_PIXELS = 8
#: Two line ends continue each other only within this many degrees of straight on.
MAX_DEFLECTION = 45.0
#: Points: the per-cell quota is `cell population ** ALPHA`; below 1, dense cells thin
#: out faster than sparse ones, so coverage stays even.
ALPHA = 0.6
#: Points: level 0's grid is `2**BASE_EXP` cells on a side, doubling per level.
BASE_EXP = 7

#: Every selector name the CLI and `GeometryConfig.selector` accept.
SELECTOR_NAMES = ("area", "class", "stroke")



def default_selector(geom_type):
    """Whole strokes for lines, area for polygons."""
    return "stroke" if "LineString" in str(geom_type) else "area"


def count_targets(n, n_levels=N_LEVELS, ratio=LEVEL_RATIO):
    """The count ladder: cumulative feature counts per level, ending at `n // ratio`."""
    return [max(1, int(n // (ratio ** (n_levels - L)))) for L in range(n_levels)]


def point_targets(n, level_bytes=LEVEL_BYTES, ratio=LEVEL_RATIO):
    """The byte budget as cumulative POINT counts: `level_bytes / 16` at level 0, times
    `ratio` per level, until a rung reaches the dataset. `[]` when level 0 already holds
    it all - one level, no ladder."""
    first = max(1, level_bytes // BYTES_PER_VERTEX)
    if n <= first:
        return []
    out, t = [], first
    while t < n:
        out.append(t)
        t *= ratio
    return out


# --- the connection -------------------------------------------------------------------

_MACROS = f"""
CREATE OR REPLACE MACRO cogp_qx(lon) AS
    round_even(greatest(least(lon / 360.0 + 0.5, 1.0), 0.0) * {SCALE}, 0)::BIGINT;
CREATE OR REPLACE MACRO cogp_qy(lat) AS
    round_even(greatest(least(
        0.5 - ln(tan(pi() / 4 + radians(greatest(least(lat, 85.051129), -85.051129)) / 2))
              / (2 * pi()), 1.0), 0.0) * {SCALE}, 0)::BIGINT;
-- core/hilbert.py's order-31 curve, one bit per step from the top: each step adds the
-- quadrant's digit and, in the lower half, rotates (and in the lower-right, reflects)
-- the rest of the square, so the next step sees it in the curve's own orientation.
CREATE OR REPLACE MACRO cogp_hilbert_step(a, k) AS
    CASE WHEN ((a.y >> k) & 1) = 0 THEN
        CASE WHEN ((a.x >> k) & 1) = 1
             THEN {{'x': 2147483647 - a.y, 'y': 2147483647 - a.x,
                   'd': a.d + 3 * (1::BIGINT << (2 * k))}}
             ELSE {{'x': a.y, 'y': a.x, 'd': a.d}} END
    ELSE {{'x': a.x, 'y': a.y, 'd': a.d + (1 + ((a.x >> k) & 1)) * (1::BIGINT << (2 * k))}}
    END;
CREATE OR REPLACE MACRO cogp_hilbert(x, y) AS
    list_reduce(range(30, -1, -1), lambda a, k: cogp_hilbert_step(a, k),
                {{'x': x::BIGINT, 'y': y::BIGINT, 'd': 0::BIGINT}}).d;
-- numpy's nan_to_num: NaN (and NULL) to 0, +/-inf to the largest finite double.
CREATE OR REPLACE MACRO cogp_finite(v) AS
    CASE WHEN v IS NULL OR isnan(v) THEN 0.0
         WHEN v = 'inf'::DOUBLE THEN 1.7976931348623157e308
         WHEN v = '-inf'::DOUBLE THEN -1.7976931348623157e308 ELSE v END;
-- core/simplify.py's quantize_errors: the vertex_err code of a tolerance in grid units.
CREATE OR REPLACE MACRO cogp_code(e) AS
    CASE WHEN e IS NULL OR NOT isfinite(e) THEN 255
         ELSE least(greatest(round_even(8 * log2(1 + e), 0), 0), 254) END::UTINYINT;
-- splitmix64 finalisation of the packed grid pair, as a uniform double in [0, 1): the
-- points quota's tie-break, keyed on the coordinates so row order cannot change it.
CREATE OR REPLACE MACRO cogp_m64(v) AS (v % 18446744073709551616::UHUGEINT)::UBIGINT;
CREATE OR REPLACE MACRO cogp_mix(z, s, k) AS
    cogp_m64(xor(z, z >> s)::UHUGEINT * k::UHUGEINT);
CREATE OR REPLACE MACRO cogp_z1(x, y) AS
    cogp_m64(xor(x::UBIGINT << 32, y::UBIGINT)::UHUGEINT + 11400714819323198485::UHUGEINT);
CREATE OR REPLACE MACRO cogp_z3(z1) AS
    cogp_mix(cogp_mix(z1, 30, 13787848793156543929), 27, 10723151780598845931);
CREATE OR REPLACE MACRO cogp_unit(z3) AS
    (xor(z3, z3 >> 31) >> 11)::DOUBLE * (1.0 / 9007199254740992.0);
"""


def prepare(con):
    """Load what the LOD SQL needs on `con`: the spatial extension and this module's
    macros. Idempotent. Stroke building also needs onager (`_load_onager`), loaded only
    when strokes are built."""
    con.execute("INSTALL spatial; LOAD spatial;")
    con.execute(_MACROS)
    return con


def _load_onager(con):
    """onager, a DuckDB community extension: connected components for the stroke graph,
    in one call rather than a label-propagation loop of one query per hop."""
    con.execute("INSTALL onager FROM community; LOAD onager;")


# --- Stage 1: one row per feature -----------------------------------------------------

def renderable_expr(geom):
    """The unrenderable rule - fewer than 2 vertices, or any non-finite coordinate - as
    one per-row expression. ST_Area/ST_Length propagate a NaN or infinite vertex at any
    position (they are arithmetic reductions); the bbox functions do not (they compare,
    and NaN never wins a comparison). One of the two always sees a bad vertex, whichever
    geometry family owns it."""
    return (f"(coalesce(ST_NPoints({geom}), 0) >= 2 "
            f"AND isfinite(ST_Area({geom})) AND isfinite(ST_Length({geom})))")


def features_sql(src, geom_col, selector="area", class_column=None):
    """Stage 1: one row per feature, in source order, as a SELECT over `src`.

    `feature_index` is the row's position in the file. `lon_min`..`lat_max` are its raw
    bbox and `multi` whether it is multi-part, which the writer needs over the whole file
    (the `geo` metadata's bbox; whether to promote single parts) - carried here so that
    takes no second scan. `cx`/`cy` are the QUANTIZED BOUNDING-BOX CENTRE (not a centroid: `io/geometry.py`'s `feature_stats` sorts by the
    same key and must agree), `ext` the quantized bbox extent the `oversize_span` rule
    reads, `npoints` what the byte ladder charges 16 B per vertex against.

    `lod_input` is the selector's measurement: `ST_Area` for area, the class column for
    class (area is never computed there), and for stroke the length in order-31 GRID
    units, since stroke importance is a `vertex_err` code and those are grid units. The
    class selector also carries `length`, its within-class tie-break; the stroke selector
    carries each line's first, second, second-to-last and last vertex on the grid as
    `end_0`..`end_7`, -1 where it is not a LineString or a vertex is not finite, and with
    a `class_column` that column as `cls`, for class-first strokes.
    """
    if selector not in SELECTOR_NAMES:
        raise ValueError(f"unknown selector {selector!r}; expected one of {SELECTOR_NAMES}")
    if selector == "class" and class_column is None:
        raise ValueError(
            "selector='class' requires class_column: pass the name of the column "
            "to carry as lod_input. There is no default taxonomy column.")
    src = str(src).replace("'", "''")
    g = "_g"
    merc = f"ST_Transform({g}, 'EPSG:4326', 'EPSG:3857', always_xy := true)"
    lod_input = {"area": f"ST_Area({g})",
                 "class": f'"{class_column}"',
                 "stroke": f"ST_Length({merc}) * {SCALE / MERCATOR_WORLD_M!r}"}[selector]
    extra = ", ST_Length(_g) AS length" if selector == "class" else ""
    if selector == "stroke" and class_column is not None:
        extra += f', "{class_column}" AS cls'
    if selector == "stroke":
        n = f"ST_NPoints({g})::INTEGER"
        pts = [f"ST_PointN({g}, 1)", f"ST_PointN({g}, 2)",
               f"ST_PointN({g}, {n} - 1)", f"ST_PointN({g}, {n})"]
        for k, p in enumerate(pts):
            lon, lat = f"ST_X({p})", f"ST_Y({p})"
            ok = f"(isfinite({lon}) AND isfinite({lat}))"
            extra += (f", CASE WHEN {ok} THEN cogp_qx({lon}) ELSE -1 END AS end_{2 * k}"
                      f", CASE WHEN {ok} THEN cogp_qy({lat}) ELSE -1 END AS end_{2 * k + 1}")
    # An empty or null geometry's bbox corners are NULL: 0.0 keeps the arithmetic finite,
    # and such a row is unrenderable, so its cx/cy/ext are never used.
    corner = "CASE WHEN {f}({g}) IS NULL OR isnan({f}({g})) THEN 0.0 ELSE {f}({g}) END"
    lon0, lon1, lat0, lat1 = (corner.format(f=f, g=g)
                              for f in ("ST_XMin", "ST_XMax", "ST_YMin", "ST_YMax"))
    # file_row_number, not row_number() OVER (): a window over the scan serializes the
    # pipeline, and every spatial function after it then runs on one thread.
    return f"""
        WITH s AS (
            SELECT file_row_number AS feature_index, * EXCLUDE (file_row_number),
                   ST_GeomFromWKB("{geom_col}") AS {g}
            FROM read_parquet('{src}', file_row_number = true)
        ), q AS (
            SELECT feature_index, {lod_input} AS lod_input,
                   cogp_qx({lon0}) AS x0, cogp_qx({lon1}) AS x1,
                   cogp_qy({lat0}) AS y_at_lat_min, cogp_qy({lat1}) AS y_at_lat_max,
                   coalesce(ST_NPoints({g}), 0)::BIGINT AS npoints,
                   {renderable_expr(g)} AS renderable,
                   ST_XMin({g}) AS lon_min, ST_YMin({g}) AS lat_min,
                   ST_XMax({g}) AS lon_max, ST_YMax({g}) AS lat_max,
                   starts_with(ST_GeometryType({g})::VARCHAR, 'MULTI')
                       OR ST_GeometryType({g})::VARCHAR = 'GEOMETRYCOLLECTION' AS multi{extra}
            FROM s
        )
        SELECT feature_index, lod_input,
               (x0 + x1) // 2 AS cx, (y_at_lat_min + y_at_lat_max) // 2 AS cy,
               greatest(x1 - x0, y_at_lat_min - y_at_lat_max) AS ext,
               renderable, npoints, lon_min, lat_min, lon_max, lat_max, multi
               {", length" if selector == "class" else ""}
               {"".join(f", end_{k}" for k in range(8)) if selector == "stroke" else ""}
               {", cls" if selector == "stroke" and class_column is not None else ""}
        FROM q
    """


# --- Stage 2: rank, cut, override -----------------------------------------------------

def _cut_by_bytes(spent, level_bytes, ratio, n_levels):
    """`searchsorted(budgets, spent, side='right')`, capped at `n_levels`: the coarsest
    level whose cumulative budget was not already spent before this feature."""
    terms = " + ".join(f"({spent} >= {level_bytes * ratio ** L})::INT"
                       for L in range(n_levels))
    return f"least({terms or '0'}, {n_levels})"


def _cut_by_counts(pos, targets):
    """The level of the feature at 0-based rank `pos`: the first L with `pos < targets[L]`,
    else the remainder level `len(targets)`."""
    whens = " ".join(f"WHEN {pos} < {int(t)} THEN {L}" for L, t in enumerate(targets))
    return f"CASE {whens} ELSE {len(targets)} END" if targets else "0"


_SPENT = "coalesce(sum(cost) OVER (ORDER BY {order} ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)"
#: Largest first, NaN last, ties in source order: the order -nan_to_num(nan=-inf) gives.
_AREA_KEY = "CASE WHEN lod_input IS NULL OR isnan(lod_input) THEN 'inf'::DOUBLE ELSE -lod_input END"
_LENGTH_KEY = "CASE WHEN length IS NULL OR isnan(length) THEN 'inf'::DOUBLE ELSE -length END"


def _class_rank(con, class_order, column="lod_input"):
    """`_cogp_rank(feature_index, r)`: each feature's class position, -1 if unknown.
    A null class is the string 'None', as `str(None)` made it."""
    values = ", ".join(f"('{str(c).replace(chr(39), chr(39) * 2)}', {i})"
                       for i, c in enumerate(class_order)) or "(NULL, NULL)"
    con.execute(f"""
        CREATE OR REPLACE TEMP TABLE _cogp_classes AS
        SELECT * FROM (VALUES {values}) t(name, r) WHERE name IS NOT NULL;
        CREATE OR REPLACE TEMP TABLE _cogp_rank AS
        SELECT f.feature_index, coalesce(c.r, -1) AS r
        FROM _cogp_feat f
        LEFT JOIN _cogp_classes c ON c.name = coalesce(f.{column}::VARCHAR, 'None');
    """)


def strokes(con, features="_cogp_feat", max_deflection=MAX_DEFLECTION, same_class=False):
    """`_cogp_stroke(feature_index, sid)`: the stroke each of `features`' rows belongs to
    (Stage 1's `feature_index` and `end_0`..`end_7`), named by its smallest
    feature_index; a feature that is not a whole LineString is a stroke of its own.

    At every node - a grid point where line ends coincide exactly - each pair of ends is
    scored by its deflection, 0 when one line carries straight on into the other. Pairs
    are accepted best first while neither end is taken, and only within
    `max_deflection`, so a T-junction's through road pairs up and its stem ends there.
    Best-first is computed as rounds of mutual-best pairs - the globally best remaining
    pair is always mutual-best, so the result is the same matching - and every pair
    carries `(deflection, node degree, node, i, j)` as its key, the order the matching
    was first written to accept them in, so ties break identically too.

    `same_class` pairs only ends whose features share a `cls` (Stage 1 carries it when
    given a class column), so a motorway never continues into a ramp or a side street.
    """
    _load_onager(con)
    cls = "cls::VARCHAR" if same_class else "NULL::VARCHAR"
    con.execute(f"""
        CREATE OR REPLACE TEMP TABLE _cogp_inc AS
        WITH raw AS (
            SELECT feature_index AS fid, {cls} AS cls, 0 AS side, (end_0 << 32) | end_1 AS node,
                   (end_2 - end_0)::DOUBLE AS ux, (end_3 - end_1)::DOUBLE AS uy
            FROM {features}
            WHERE least(end_0, end_1, end_2, end_3, end_4, end_5, end_6, end_7) >= 0
            UNION ALL
            SELECT feature_index, {cls}, 1, (end_6 << 32) | end_7,
                   (end_4 - end_6)::DOUBLE, (end_5 - end_7)::DOUBLE
            FROM {features}
            WHERE least(end_0, end_1, end_2, end_3, end_4, end_5, end_6, end_7) >= 0
        ), unit AS (
            SELECT fid, cls, fid * 2 + side AS e, side, node, sqrt(ux * ux + uy * uy) AS n, ux, uy
            FROM raw
        )
        SELECT fid, cls, e, node, ux / n AS ux, uy / n AS uy,
               row_number() OVER (PARTITION BY node ORDER BY side, fid) - 1 AS pos,
               count(*) OVER (PARTITION BY node) AS deg
        FROM unit WHERE n > 0;

        CREATE OR REPLACE TEMP TABLE _cogp_avail AS
        WITH p AS (
            SELECT a.e, b.e AS o, a.deg, a.node,
                   180 - degrees(acos(greatest(least(a.ux * b.ux + a.uy * b.uy, 1.0), -1.0)))
                       AS defl,
                   least(a.pos, b.pos) AS pi, greatest(a.pos, b.pos) AS pj
            FROM _cogp_inc a JOIN _cogp_inc b ON a.node = b.node AND a.fid <> b.fid
                {"AND a.cls IS NOT DISTINCT FROM b.cls" if same_class else ""}
        )
        SELECT e, o, (defl, deg, node, pi, pj) AS k FROM p WHERE defl <= {max_deflection};

        CREATE OR REPLACE TEMP TABLE _cogp_matched (e BIGINT, o BIGINT);
    """)
    while True:
        con.execute("""
            CREATE OR REPLACE TEMP TABLE _cogp_best AS
            SELECT e, arg_min(o, k) AS o FROM _cogp_avail GROUP BY e;
            CREATE OR REPLACE TEMP TABLE _cogp_new AS
            SELECT b1.e, b1.o FROM _cogp_best b1
            JOIN _cogp_best b2 ON b1.o = b2.e AND b2.o = b1.e WHERE b1.e < b1.o;
        """)
        if not con.sql("SELECT count(*) FROM _cogp_new").fetchall()[0][0]:
            break
        # Pairs touching a just-matched end leave `_cogp_avail`, so later rounds only see
        # the few contested high-degree nodes.
        con.execute("""
            INSERT INTO _cogp_matched SELECT e, o FROM _cogp_new;
            CREATE OR REPLACE TEMP TABLE _cogp_taken AS
                SELECT e FROM _cogp_new UNION ALL SELECT o FROM _cogp_new;
            CREATE OR REPLACE TEMP TABLE _cogp_avail AS
                SELECT a.* FROM _cogp_avail a
                ANTI JOIN _cogp_taken t1 ON a.e = t1.e
                ANTI JOIN _cogp_taken t2 ON a.o = t2.e;
        """)
    if con.sql("SELECT count(*) FROM _cogp_matched").fetchall()[0][0]:
        # onager returns an arbitrary id per component for every node with an edge; the
        # smallest feature_index names the stroke. GROUP BY + join, not a window: the
        # window cost more than onager itself on 25.8M edges.
        con.execute("""
            CREATE OR REPLACE TEMP TABLE _cogp_cc AS
            SELECT node_id AS fid, component FROM onager_cmm_components(
                (SELECT e // 2 AS src, o // 2 AS dst FROM _cogp_matched));
            CREATE OR REPLACE TEMP TABLE _cogp_cc AS
            SELECT c.fid, m.sid FROM _cogp_cc c
            JOIN (SELECT component, min(fid) AS sid FROM _cogp_cc GROUP BY component) m
            USING (component);
        """)
    else:
        con.execute("CREATE OR REPLACE TEMP TABLE _cogp_cc (fid BIGINT, sid BIGINT)")
    con.execute(f"""
        CREATE OR REPLACE TEMP TABLE _cogp_stroke AS
        SELECT f.feature_index, coalesce(c.sid, f.feature_index) AS sid
        FROM {features} f LEFT JOIN _cogp_cc c ON c.fid = f.feature_index;
    """)


def assign(con, features, **kw):
    """Stage 2 as an Arrow table in source order: `feature_index`, `lod_level` (uint8),
    `hilbert` (int64), plus the stroke code for the stroke selector, whose per-level code
    ranges ride in the schema metadata (`level_codes`). `assign_table` is the same, kept
    in DuckDB; see it for the rules and the keywords."""
    codes = assign_table(con, features, **kw)
    cols = ["feature_index", "lod_level", "hilbert"] + (
        [STROKE_CODE_COLUMN] if codes is not None else [])
    lut = con.sql(f"SELECT {', '.join(cols)} FROM _cogp_lut ORDER BY feature_index"
                  ).to_arrow_table()
    lut = lut.cast(pa.schema(
        [("feature_index", pa.int64()), ("lod_level", pa.uint8()), ("hilbert", pa.int64())]
        + ([(STROKE_CODE_COLUMN, pa.uint8())] if codes is not None else [])))
    if codes is None:
        return lut
    return lut.replace_schema_metadata({b"level_codes": json.dumps(codes).encode()})


def assign_table(con, features, *, selector, class_order=None, n_levels=None, ratio=4,
                 targets=None, level_bytes=LEVEL_BYTES, level_ratio=LEVEL_RATIO,
                 oversize_span=None):
    """Stage 2: write `_cogp_lut` on `con` - one row per feature: `feature_index`,
    `lod_level` (uint8), `hilbert` (int64), `ext` (the quantized extent, for the
    manifest's `max_extent`), and for the stroke selector its stroke code. Returns the
    stroke selector's `[min, max]` code per level present, else `None`. `features` names
    a table or view on `con` with Stage 1's columns (`features_sql`).

    `level_bytes` set: rank, then cut at cumulative byte budgets (`level_bytes *
    level_ratio**L`, `n_levels` of them before one remainder level). Unrenderable features
    and unknown classes are left out of the ranking, so they spend no budget.
    `n_levels=None` adds budgets until one holds every renderable byte, so no level is a
    catch-all for whatever four budgets left over - on a continent that remainder was
    8.4 GB. `level_bytes=None`: the count ladder (`targets`, else `count_targets` with
    `ratio`, over `n_levels`, default 4).

    The stroke selector with a `class_order` ranks strokes by class first - a stroke's
    class is the best among its renderable segments, unknown classes after every known
    one - then by importance, and chains segments only within one class (Stage 1 must
    carry `cls`). Without class, the longest geometric chains win: on the contiguous US
    level 0 held 36 winding rural roads and no interstate.

    Then the overrides: any feature whose quantized extent exceeds `oversize_span` goes
    to level 0 - every viewport it touches needs it - and an unrenderable one to
    `NULL_LEVEL`, with `hilbert = -1`. The stroke selector's lookup table also carries
    each level's `[min, max]` stroke code in its schema metadata (`level_codes`).
    """
    if selector not in SELECTOR_NAMES:
        raise ValueError(f"unknown selector {selector!r}; expected one of {SELECTOR_NAMES}")
    if selector == "class" and class_order is None:
        raise ValueError(
            "selector='class' requires class_order: pass the class names in "
            "priority order, coarsest first. There is no default taxonomy.")
    capped = level_bytes is not None
    if capped and int(level_bytes) <= 0:
        raise ValueError(
            f"level_bytes must be a positive byte budget, got {level_bytes!r}; "
            "pass level_bytes=None for the count-based ladder instead")
    con.execute(f"CREATE OR REPLACE TEMP TABLE _cogp_feat AS SELECT * FROM {features}")
    n = con.sql("SELECT count(*) FROM _cogp_feat").fetchall()[0][0]
    if n_levels is None and capped:
        total = con.sql(f"SELECT coalesce(sum(npoints), 0) * {BYTES_PER_VERTEX} "
                        "FROM _cogp_feat WHERE renderable").fetchall()[0][0]
        n_levels = 1
        while level_bytes * level_ratio ** (n_levels - 1) < total:
            n_levels += 1
    elif n_levels is None:
        n_levels = N_LEVELS
    cost = f"npoints * {BYTES_PER_VERTEX}"

    def cut(rank_sql, order, count_n=None, counts_as_budgets=False):
        """Levels for the rows `rank_sql` yields (`feature_index`, `cost`, sort keys),
        cut in `order`; rows it leaves out take the remainder level.

        `counts_as_budgets`: cut the count ladder the way the byte ladder is cut, a
        count being a budget of one per row - which is how strokes always did it, and
        differs from `_cut_by_counts` only for an explicit `targets` out of order."""
        if capped:
            level = _cut_by_bytes(_SPENT.format(order=order), level_bytes, level_ratio,
                                  n_levels)
            rest = n_levels
        else:
            t = list(targets) if targets is not None else count_targets(
                count_n, n_levels, ratio)
            pos = f"(row_number() OVER (ORDER BY {order}) - 1)"
            if counts_as_budgets:
                terms = " + ".join(f"({pos} >= {int(v)})::INT" for v in t)
                level = f"least({terms or '0'}, {len(t)})"
            else:
                level = _cut_by_counts(pos, t)
            rest = len(t)
        con.execute(f"""
            CREATE OR REPLACE TEMP TABLE _cogp_lv AS
            SELECT f.feature_index, coalesce(r.level, {rest}) AS level
            FROM _cogp_feat f LEFT JOIN (
                SELECT feature_index, {level} AS level FROM ({rank_sql})) r
            USING (feature_index);
        """)

    stroke_code = join_code = ""
    if selector == "area":
        where = "WHERE renderable" if capped else ""
        cut(f"SELECT feature_index, {cost} AS cost, {_AREA_KEY} AS k FROM _cogp_feat {where}",
            "k, feature_index", count_n=n)
    elif selector == "class":
        _class_rank(con, class_order)
        if capped:
            cut(f"""SELECT f.feature_index, {cost} AS cost, r.r, {_LENGTH_KEY} AS k
                    FROM _cogp_feat f JOIN _cogp_rank r USING (feature_index)
                    WHERE r.r >= 0 AND f.renderable""",
                "r, k, feature_index")
        else:
            # Whole classes at a time, `class_order` bucketed into `n_levels` chunks:
            # dropping a class degrades a network evenly, dropping segments punctures it.
            per = max(1, -(-len(class_order) // max(1, n_levels)))
            con.execute(f"""
                CREATE OR REPLACE TEMP TABLE _cogp_lv AS
                SELECT feature_index, CASE WHEN r >= 0 AND {len(class_order)} > 0
                                           THEN least(r // {per}, {n_levels})
                                           ELSE {n_levels} END AS level
                FROM _cogp_rank;
            """)
    else:
        by_class = class_order is not None
        strokes(con, same_class=by_class)
        if by_class:
            _class_rank(con, class_order, column="cls")
        # Importance is the code of the stroke's whole length (every member, NaN as 0),
        # over MIN_PIXELS: the tolerance at which the stroke shrinks below that many
        # pixels, on the same log scale as vertex_err.
        con.execute(f"""
            CREATE OR REPLACE TEMP TABLE _cogp_code AS
            SELECT s.feature_index, s.sid,
                   cogp_code(sum(cogp_finite(f.lod_input)) OVER (PARTITION BY s.sid)
                             / {float(MIN_PIXELS)}) AS code
            FROM _cogp_stroke s JOIN _cogp_feat f USING (feature_index);
        """)
        stroke_cost = f"sum({cost})" if capped else "1"
        srank = (f"min(CASE WHEN r.r >= 0 THEN r.r ELSE {len(class_order)} END)"
                 if by_class else "0")
        ranked = f"""
            SELECT s.sid, {srank} AS srank, any_value(c.code) AS code,
                   sum(cogp_finite(f.lod_input)) AS slen, {stroke_cost} AS cost
            FROM _cogp_stroke s JOIN _cogp_feat f USING (feature_index)
            JOIN _cogp_code c USING (feature_index)
            {"JOIN _cogp_rank r USING (feature_index)" if by_class else ""}
            WHERE f.renderable GROUP BY s.sid"""
        n_strokes = con.sql(f"SELECT count(*) FROM ({ranked})").fetchall()[0][0]
        order = "srank, code DESC, slen DESC, feature_index"
        cut(f"SELECT sid AS feature_index, cost, srank, code, slen FROM ({ranked})", order,
            count_n=n_strokes, counts_as_budgets=True)
        # `_cogp_lv` is keyed by stroke here; spread it back over the stroke's members.
        # A stroke with no renderable member was never ranked: the remainder level.
        con.execute(f"""
            CREATE OR REPLACE TEMP TABLE _cogp_lv AS
            SELECT s.feature_index,
                   CASE WHEN f.renderable THEN l.level ELSE {n_levels} END AS level
            FROM _cogp_stroke s JOIN _cogp_feat f USING (feature_index)
            JOIN _cogp_lv l ON l.feature_index = s.sid;
        """)
        stroke_code = f", c.code::UTINYINT AS {STROKE_CODE_COLUMN}"
        join_code = "JOIN _cogp_code c USING (feature_index)"
    oversize = (f"WHEN f.ext > {int(oversize_span)} THEN 0" if oversize_span is not None
                else "")
    con.execute(f"""
        CREATE OR REPLACE TEMP TABLE _cogp_lut AS
        SELECT f.feature_index::BIGINT AS feature_index,
               (CASE WHEN NOT f.renderable THEN {NULL_LEVEL} {oversize}
                     ELSE l.level END)::UTINYINT AS lod_level,
               (CASE WHEN f.renderable THEN cogp_hilbert(f.cx, f.cy) ELSE -1 END)::BIGINT
                   AS hilbert,
               f.ext::BIGINT AS ext {stroke_code}
        FROM _cogp_feat f JOIN _cogp_lv l USING (feature_index) {join_code};
    """)
    ranges = con.sql(f"""
        SELECT lod_level, min({STROKE_CODE_COLUMN}), max({STROKE_CODE_COLUMN}) FROM _cogp_lut
        WHERE lod_level <> {NULL_LEVEL} GROUP BY lod_level ORDER BY lod_level
    """).fetchall() if selector == "stroke" else None
    _drop_scratch(con, keep="_cogp_lut")
    return None if ranges is None else [[int(a), int(b)] for _, a, b in ranges]


def _drop_scratch(con, keep):
    """Drop this module's per-feature temp tables but `keep`: a build sorts on the same
    connection next, and they would hold memory through it."""
    for (name,) in con.sql("SELECT table_name FROM duckdb_tables() WHERE temporary "
                           "AND starts_with(table_name, '_cogp_')").fetchall():
        if name != keep:
            con.execute(f"DROP TABLE IF EXISTS {name}")


# --- points ----------------------------------------------------------------------------

def density_levels(con, points, targets, alpha=ALPHA, base_exp=BASE_EXP):
    """One level per point, written to `_cogp_point_lv(pos, lod_level)`.

    `points` names a table or view with `pos` (unique) and the quantized `x`, `y` of every
    point to level - only renderable ones. Points are not ranked the way shapes are; even
    coverage is what matters. Each level lays a grid over the still-unassigned points and
    admits a sublinear share of every cell - `ceil(population**alpha * m)` of them, `m`
    found by bisection so the level gets exactly its target - so a dense cell gives up
    proportionally more than a sparse one. Within a cell, points go in order of a hash of
    their coordinates, so the result does not depend on row order. Points left when the
    targets run out take level `len(targets)`.
    """
    # The hash in three materialized steps: each macro uses its argument twice, so
    # nesting them in one expression would repeat the earlier steps' arithmetic.
    con.execute(f"""
        CREATE OR REPLACE TEMP TABLE _cogp_un AS
        SELECT pos, x::BIGINT AS x, y::BIGINT AS y, cogp_z1(x, y) AS z FROM {points};
        CREATE OR REPLACE TEMP TABLE _cogp_un AS
        SELECT pos, x, y, cogp_z3(z) AS z FROM _cogp_un;
        CREATE OR REPLACE TEMP TABLE _cogp_un AS
        SELECT pos, x, y, cogp_unit(z) AS r FROM _cogp_un;
        CREATE OR REPLACE TEMP TABLE _cogp_point_lv (pos BIGINT, lod_level UTINYINT);
    """)
    total = con.sql("SELECT count(*) FROM _cogp_un").fetchall()[0][0]
    if total:
        x0, y0, x1, y1 = con.sql("SELECT min(x), min(y), max(x), max(y) FROM _cogp_un"
                                 ).fetchall()[0]
    for L, target in enumerate(targets):
        left = con.sql("SELECT count(*) FROM _cogp_un").fetchall()[0][0]
        if not left:
            break
        need = target - (total - left)
        if need <= 0:
            continue
        if need >= left:
            con.execute(f"INSERT INTO _cogp_point_lv SELECT pos, {L} FROM _cogp_un;"
                        "DELETE FROM _cogp_un;")
            continue

        def cell(g):
            gx = f"least(greatest(((x - {x0}) * {g}) // {max(1, x1 - x0 + 1)}, 0), {g - 1})"
            gy = f"least(greatest(((y - {y0}) * {g}) // {max(1, y1 - y0 + 1)}, 0), {g - 1})"
            return f"({gx} * {g} + {gy})"

        # Coarsen until the grid can express a quota this small: every non-empty cell
        # keeps at least one point, so the non-empty cell count is the floor.
        g = 1 << (L + base_exp)
        while g > 1:
            cells = con.sql(f"SELECT count(DISTINCT {cell(g)}) FROM _cogp_un").fetchall()[0][0]
            if cells <= need:
                break
            g >>= 1
        con.execute(f"""
            CREATE OR REPLACE TEMP TABLE _cogp_rk AS
            SELECT pos, r, rank, pow(size::DOUBLE, ?) AS q FROM (
                SELECT pos, r,
                       row_number() OVER (PARTITION BY c ORDER BY r, pos) AS rank,
                       count(*) OVER (PARTITION BY c) AS size
                FROM (SELECT pos, r, {cell(g)} AS c FROM _cogp_un))
        """, [float(alpha)])
        lo, hi = 0.0, float(left)
        for _ in range(60):
            mid = (lo + hi) / 2.0
            got = con.execute("SELECT count(*) FROM _cogp_rk WHERE rank <= ceil(q * ?)",
                              [mid]).fetchall()[0][0]
            if got < need:
                lo = mid
            else:
                hi = mid
        # Over the target by ties: every cell keeps its first pick before any cell its
        # second, ties in rank broken by the coordinate hash.
        con.execute(f"""
            INSERT INTO _cogp_point_lv
            SELECT pos, {L} FROM _cogp_rk WHERE rank <= ceil(q * ?)
            ORDER BY rank, r, pos LIMIT {int(need)}
        """, [hi])
        con.execute(f"DELETE FROM _cogp_un WHERE pos IN "
                    f"(SELECT pos FROM _cogp_point_lv WHERE lod_level = {L})")
    con.execute(f"INSERT INTO _cogp_point_lv SELECT pos, {len(targets)} FROM _cogp_un")
