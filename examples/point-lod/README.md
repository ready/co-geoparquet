# Point overview coverage on three BSL layers

[Texas levels](tx-levels.png) · [California levels](ca-levels.png) · [Mississippi levels](ms-levels.png)

Each sheet shows the previous writer's L0 followed by every cumulative level from
the coverage-based writer. The top row fits the source extent in Web Mercator.
The bottom row holds a 35 km projected window fixed around Austin, Fresno or
Jackson. Every panel uses the same 4 px marker diameter on a 1100 × 820 reference
viewport before reduction for display. Overlapping markers share an ink color.
The coverage label below each column refers to the statewide extent.

The Texas and California inputs are the curated development BSL location layers.
The Mississippi input is the 1,291,980-row BSL layer used for the statewide map
comparison. All source coordinates were included. Test files contained geometry
only. The California layer has 270,571 records and represents this particular
extract. Both builds used the same source per state. The previous writer used a
131,072-point first target, with each succeeding target four times larger.

| Cumulative points displayed | Texas | California | Mississippi |
|---|---:|---:|---:|
| Previous L0 | 131,072 | 131,072 | 131,072 |
| New L0 | 16,785 | 6,228 | 15,395 |
| Through L1 | 67,140 | 24,912 | 61,580 |
| Through L2 | 268,560 | 99,648 | 246,320 |
| Through L3 | 1,074,240 | 270,571 | 985,280 |
| Through L4 | 4,296,960 | — | 1,291,980 |
| Through L5 | 10,061,469 | — | — |

| Reference-grid and viewer check | Texas | California | Mississippi |
|---|---:|---:|---:|
| Occupied cells in full data | 18,650 | 6,919 | 17,105 |
| Cells represented by previous L0 | 80.1% | 99.2% | 94.1% |
| Cells represented by new L0 | 90.0% | 90.0% | 90.0% |
| New L0 bbox area / full bbox area (lon/lat) | 99.45% | 99.56% | 99.83% |
| Cells represented through new L1 | 99.3% | 99.5% | 99.6% |
| Planned rows at statewide fit, 60,000-row viewer budget | 67,140 | 24,912 | 61,580 |

The fitted camera selected L0 and L1 in all three states. The reader budgets its
estimate of how many points will be visible and fetches whole row groups. This
can put actual rows above 60,000. At the original Mississippi test camera
(zoom 6.2), the plan also selected 61,580 rows. For each state the complete new
artifact has exactly the same coordinate multiset as its source, including
duplicate locations.
