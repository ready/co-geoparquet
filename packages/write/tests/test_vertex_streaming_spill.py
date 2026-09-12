"""Task 5 item 3: prove the spilling sort genuinely spills to disk on real
data -- not just that `memory_limit`/`temp_directory` reach the DuckDB
connection (already covered by test_vertex_stream.py), but that a build under
a memory ceiling far below the input's working set actually completes AND
leaves spill evidence behind while it runs. This is the claim that motivates
the whole streaming rewrite (~43 GB projected for California's 16.1M
buildings under the old in-memory path); without this test, the spilling
path ships unproven.

Uses the FULL real LA buildings file (2,957,071 rows, real WKB geometry --
READ-ONLY, never written to) rather than a synthetic payload. Two earlier
attempts at a spill test (documented in this project's task-3 report)
concluded spilling was broken, using a compressible synthetic payload (e.g.
millions of copies of one identical value) -- DuckDB's own internal
compression squashes that to a few MB in memory and never creates real
pressure, producing a false "never spills" negative. Real WKB geometry is
incompressible enough to create genuine pressure; this test also serves as a
regression guard against reintroducing that mistake.

`memory_limit=800MB` was chosen empirically: on this file, 500 MB throws
`duckdb.OutOfMemoryException` (no spilling regime at all below that), while
600-1000MB reliably spills several hundred MB and completes in ~6s. 800MB
sits in the middle of that band, away from both edges, to keep this test
non-flaky.
"""
import os

import pytest
import threading
import time

from co_geoparquet.build.feature_builder import spilling_sort

#: The spilling sort can only be PROVEN to spill against a working set far larger than the
#: memory limit under test, so this module needs a genuinely large file and cannot use the
#: committed sample the other write-side tests share. Point `COGP_BUILDINGS_LA` at one to run
#: it; without that the module skips, because a sort that fits in memory proves nothing here.
BUILDINGS_LA = os.environ.get("COGP_BUILDINGS_LA", "")
_TOTAL_ROWS = int(os.environ.get("COGP_BUILDINGS_LA_ROWS", "0"))

pytestmark = pytest.mark.skipif(
    not (BUILDINGS_LA and _TOTAL_ROWS and os.path.exists(BUILDINGS_LA)),
    reason="set COGP_BUILDINGS_LA (and COGP_BUILDINGS_LA_ROWS) to a large source file to "
           "exercise the spilling sort under real memory pressure",
)


def _run_with_spill_poll(src, *, sort_memory_limit, temp_directory, **kw):
    """Runs `spilling_sort` to completion, polling `temp_directory` on a
    background thread throughout. DuckDB deletes its own temp files once a
    query finishes with them, so checking the directory only AFTER the
    generator is drained would see it empty even after a genuine spill --
    the evidence has to be caught while the build is still running.
    """
    seen_files = set()
    max_bytes = [0]
    stop = threading.Event()

    def poll():
        while not stop.is_set():
            try:
                files = os.listdir(temp_directory)
            except FileNotFoundError:
                files = []
            total = 0
            for f in files:
                seen_files.add(f)
                try:
                    total += os.path.getsize(os.path.join(temp_directory, f))
                except OSError:
                    pass  # file removed between listdir() and getsize()
            max_bytes[0] = max(max_bytes[0], total)
            time.sleep(0.02)

    t = threading.Thread(target=poll, daemon=True)
    t.start()
    n_rows = 0
    try:
        for batch in spilling_sort(src, sort_memory_limit=sort_memory_limit,
                                   temp_directory=str(temp_directory), **kw):
            n_rows += batch.num_rows
    finally:
        stop.set()
        t.join(timeout=5)
    return n_rows, seen_files, max_bytes[0]


class TestGenuineSpillOnRealData:
    """A memory_limit far below the full file's working set must still
    complete, and must leave real spill evidence in temp_directory while it
    runs -- not merely accept the config without using it."""

    def test_full_la_buildings_spills_under_a_tight_memory_limit(self, tmp_path):
        temp_dir = tmp_path / "spill"
        temp_dir.mkdir()

        n_rows, seen_files, max_bytes = _run_with_spill_poll(
            BUILDINGS_LA, sort_memory_limit="800MB", temp_directory=temp_dir,
            selector="area", batch_size=50_000)

        assert n_rows == _TOTAL_ROWS, (
            f"expected every row of the real file to be drained, got {n_rows}")
        assert seen_files, (
            "no spill files were ever observed in temp_directory during the "
            "build -- the spilling sort did not spill under this memory_limit "
            "(either it fit entirely in memory, proving nothing, or spilling "
            "genuinely did not happen)")
        assert max_bytes > 50 * 1024 * 1024, (
            f"only {max_bytes} B of spill observed concurrently -- too small "
            "to be confident this reflects a genuine spill under real memory "
            "pressure rather than an incidental temp file")
