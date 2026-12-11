# Adaptive line levels

[Statewide and regional overview comparison](line-overviews.png)

The writer keeps the existing stroke ranking and the 2 MiB opening geometry budget. Each successive level is measured against occupied 2 px cells across reference views. The reader uses a separate full-extent target of 60% coverage.

The table gives cumulative rows and the share of full-network pixels reached in an independent 1100 × 820 raster at a constant 2 px line width. The Mississippi camera is centered on the state at zoom 6.2. The Los Angeles camera fits the road layer at zoom 9.43.

| Through level | Mississippi fiber rows | Pixel coverage | LA road rows | Pixel coverage |
|---|---:|---:|---:|---:|
| L0 | 2,062 | 39.8% | 14,161 | 19.0% |
| L1 | 3,942 | 54.2% | 35,101 | 34.5% |
| L2 | 5,277 | 61.3% | 58,590 | 49.7% |
| L3 | 9,174 | 74.7% | 80,677 | 61.5% |
| L4 | 14,617 | 84.5% | 117,561 | 76.2% |
| L5 | 21,248 | 90.6% | 160,819 | 87.0% |
| L6 | 34,763 | 95.8% | 199,097 | 92.4% |
| L7 | 54,617 | 98.3% | 228,227 | 95.1% |
| L8 | 84,039 | 99.4% | 301,088 | 98.7% |
| L9 | 164,610 | 100.0% | 412,500 | 99.8% |
| L10 | — | — | 682,066 | 100.0% |

At the default 60,000-row reader budget both overview cameras selected L2. The published artifacts selected 30,223 Mississippi lines and 63,886 LA lines at those cameras. The new files selected 5,277 and 58,590 respectively. At city zoom 13, the Jackson and downtown LA queries reached the final levels in their viewports. Every original row, including its geometry and attributes, was verified in both outputs.

The largest adjacent changes in independent 2 px rasters across six cameras per dataset were 16.9 percentage points for Mississippi and 15.7 points for LA. The 15-point target applies to the writer’s sampled cells and views.
