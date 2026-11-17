"""Every column name the writer reserves, hides or adds, in one place.

Three kinds:

    output      written into the artifact when asked for: `lod_level`, `vertex_err`
    reserved    `__cogp_*`: an input may not use the prefix, so the quantized point
                columns can never collide with a passthrough attribute
    hidden      `_lv`, `_h`, `_ext`, `_bytes`, `_sc`: carried through the sort and the
                row-group cut, dropped before a row is written

and `NULL_LEVEL`, the level an unrenderable row takes: written, in no manifest layer.
"""

NULL_LEVEL = 255

# --- output ----------------------------------------------------------------------------

#: Name of the optional per-row LOD column (`BuildConfig.lod_column`, off by
#: default). Named once here because all four builders write it, all four have to
#: refuse to shadow an input column of the same name, and `check_lod_column_free`
#: below is the shared half of that rule.
LOD_COLUMN = "lod_level"

#: Name of the optional per-vertex Douglas-Peucker importance column
#: (`GeometryConfig.vertex_err`, off by default). Written by the two geometry
#: builders only - a point has no vertex error - and always as the column
#: IMMEDIATELY BEFORE `geometry`, so its chunk is physically contiguous with the
#: geometry span and a reader fetches both in one range (see `_verr_length` and
#: docs/FORMAT.md's "vertex_err" section).
VERTEX_ERR_COLUMN = "vertex_err"

# --- reserved ------------------------------------------------------------------------------

#: Internal columns PointPipeline appends to carry quantized coordinates and the
#: Hilbert index into the low-level builder (build/point_builder.py).
#: Reserved so they can never collide with a passthrough attribute column from
#: the input GeoParquet - `x` and `y` in particular are extremely common
#: attribute names, and a plain "x"/"y" collision either crashes
#: (ArrowInvalid: Multiple matches for FieldRef.Name(x)) or, worse, resolves
#: silently to the wrong column later on. See this module's own
#: `_resolve_leaf_index` for the other half of this fix.
COGP_X = "__cogp_x"
COGP_Y = "__cogp_y"
COGP_HILBERT = "__cogp_hilbert"
# The SOURCE lon/lat, carried through so the writer never has to reconstruct a coordinate
# from its quantized form. `__cogp_x`/`__cogp_y` are index inputs -- they feed the Hilbert
# key and the density quota, both of which work in grid space -- and they are lossy by
# construction (18.7mm). Writing the de-quantized grid value back out made every point
# artifact unfaithful to its source for no benefit: the output is float64 either way, so it
# was paying 16 bytes per vertex to store ~31 bits per axis. See build/geometry_builder.py, which
# reads source coordinates directly and is bit-faithful as a result.
COGP_LON = "__cogp_lon"
COGP_LAT = "__cogp_lat"
RESERVED_PREFIX = "__cogp_"

# --- hidden --------------------------------------------------------------------------------

#: Hidden per-row LOD level column carried through a streaming sort and dropped before the
#: artifact is written. Shared by both streaming builders.
LEVEL_COLUMN = "_lv"

#: The sort's Hilbert key, and each feature's quantized extent (for the manifest's
#: `max_extent`).
HILBERT_COLUMN = "_h"
EXTENT_COLUMN = "_ext"

#: Each row's raw geometry bytes, which the row-group byte budget counts.
BYTES_COLUMN = "_bytes"

#: The stroke selector's per-feature code: caps `vertex_err` in the writer.
STROKE_CODE_COLUMN = "_sc"
