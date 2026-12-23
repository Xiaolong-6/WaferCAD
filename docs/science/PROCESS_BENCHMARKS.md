# Process geometry benchmarks

These benchmarks verify the current geometric contract. They do not validate a deposition or etching process against experimental data.

## Coordinates and model scope

X, Y and Z are stored in µm. The model consists of non-overlapping XY regions with ordered physical material intervals in Z. A region stack may contain true Z gaps, so the canonical model can represent released cavities, suspended films, and mask-under-cut overhangs in addition to ordinary vertical steps and trenches. It is still a geometric process model rather than a general-purpose solid/physics solver.

Directional coverage adds the requested Z amount on the local exposed horizontal face inside the operation footprint. It skips the outward Z cap of a `conformal-sidewall` surrogate: that finite-width proxy represents a vertical film, so it must not receive a directional cap. Real horizontal surfaces still receive deposition. Extend requires the target material to be exposed on that face; a directional blanket can leave a sidewall exposed, so a test of fully buried target rejection must also cover that wall.

Conformal is evaluated with one shared coating kernel for Deposit and Extend and one shared Process Geometry Kernel v2 topology contract. Stage 1 coats every topology-v2 exposed horizontal face inside the selected Mask / Invert / Whole-face area. Deposit uses a new layer id; Extend reuses the selected target layer id, so coating that touches the existing target merges into it. Directional Extend is intentionally different: it only thickens locations where the target is already exposed. Stage 2 offsets the original physical edges exposed inside each opening by the same thickness in XY, clips the bands to that opening, then accepts only topology-v2 `material-wall` or `void-wall` targets. Equal-height computational partitions are rejected before mutation. `material-wall` spans to the adjacent lower surface on Front (or higher surface on Back); `void-wall` spans the true uncovered wall interval.

The lateral offset equals the physical Z thickness: Z = 1 µm produces a 1 µm XY normal offset. Section and 3D may exaggerate Z for visibility, but that display scaling is never fed back into process geometry.

Directional Etch removes material vertically from the active face, crossing contiguous layer boundaries as necessary. With a Material target it is selective: only the selected exposed material is removed and the etch stops when a different material becomes exposed. Directional Etch also stops at a true Z void instead of jumping across a released cavity.

Isotropic release requires one selected exposed material. The selected exposed surface is the etch seed; the geometric front advances by the requested Radius using a bounded Z-sliced Euclidean-distance approximation, and its XY footprint expands laterally beyond the seed/mask opening. Only the selected material is subtracted, which permits undercut beneath non-target masks while retaining support regions that lie outside the chosen radius. The resulting gaps are canonical material geometry consumed directly by Section and 3D. This is geometric selectivity, not a calibrated XeF₂/HF chemistry or transport model.

Rough and Pyramid Etch surface modes attach deterministic render-only appearance metadata to the newly exposed ideal face. They do not change the canonical material intervals used by these geometry benchmarks. Section and 3D consume the same morphology field, while Main/Mask use only subtle plan-view darkening. Implant is likewise stored separately from material layers; its surviving annotation volume is clipped against the current material structure after later Etch operations. These display/annotation contracts are tested separately from the material-volume benchmark values below.

## Analytic fixtures

All fixtures use a 20 × 20 µm rectangular base, Z thickness 10 (`−5 … +5`), a feature height/depth of 2, a coating amount of 1, and a Section from `(−9, 0)` to `(9, 0)`.

| Fixture         | Initial feature                         | Directional coating at probe | Conformal coating at probe | Front probe |
| --------------- | --------------------------------------- | ---------------------------- | -------------------------- | ----------- |
| Step            | Left half raised to Z = 7               | Z = 5 … 6                    | Z = 5 … 8                  | `(0.1, 0)`  |
| Trench          | Central 4 µm strip etched to Z = 3      | Z = 3 … 4                    | Z = 3 … 6                  | `(1.9, 0)`  |
| Isolated island | Central 4 × 4 µm island raised to Z = 7 | Z = 5 … 6                    | Z = 5 … 8                  | `(2.1, 0)`  |

Back fixtures mirror these intervals about Z = 0. Tests also check the upper face, far field, both island side directions, and the rounded corner outside the buffer.

The Directional blanket volume is 400 µm² × Z thickness in each fixture. With Z = 1 µm, the lateral normal offset is also 1 µm. Expected Conformal volumes are:

- Step: 440.
- Trench: 480.
- Island: `400 + 2 × (16 + π)`, within 0.05 of the polygonal circular-buffer approximation.

A separate 100000 × 100000 µm regression verifies that the same Z = 1 µm still produces only a 1 µm XY offset on a wafer-scale model. This prevents the earlier failure mode where the renderer's Z exaggeration produced ~1000 µm-wide rings around ordinary mask openings.

A multi-opening wafer fixture also etches an array of circular openings through a blanket layer before applying Conformal. This protects the dense/repeated-mask path: boundary buffering must complete for many closed rings and must leave a sidewall coating around each opening. The fixture was added after repeated circular mask geometry exposed a polygon-clipping degeneracy in the former capsule-union buffer construction.

A separate rough-step regression injects a sub-grid uncovered slit at a step boundary and verifies that topology v2 classifies it as a `numerical-crack` and it is healed before Conformal true-void detection. This protects against the failure mode where a numerical partition seam is rendered as a full-depth crack and then receives conformal material down into the model interior. The healing threshold is 0.1 nm, matching the compact storage grid; this numerical tolerance does not quantize all canonical lengths. Wider intentional trenches remain geometry.

Tests etch 1.5 µm through a 2 × 2 µm area and verify a volume reduction of 6 µm³, including removal across material interfaces. Browser review projects additionally show a 6 × 8 µm etched area in the 3D and Section views.

## Scale and continuity checks

- A 20 nm square through-hole coated with 1 nm of film retains an 18 nm square opening on both 632 µm and 633 µm substrates. The Base retains its original footprint.
- An opening separated from a step receives the horizontal film only. Adding another opening on the raised surface must leave the local thickness unchanged.
- Under fixed-angle Direct, an occupied polygonal Z interval casts a continuous shadow. The kernel unions both endpoint projections with the swept edges of the exterior and hole rings. For a 1 µm-high bar at 80° tilt and zero azimuth, the geometric shadow extends approximately 5.67128 µm from the bar. A 50 nm bar must block the full interval even when the projected height step exceeds its width. Optional resist aperture openings still use sampled visibility and require a convergence check.

## Permanent verification

`site/tests/process-benchmarks.test.mjs` checks both faces, material intervals, non-overlapping region partitions, stack ordering, coating volumes, etch volume, Directional Extend, Deposit-equivalent Conformal Extend coverage, exposed-target preconditions, ROI render-only behavior, and independent Section/3D interval agreement.

`site/process-topology.js` derives Section slices, exact-Z extrusion groups, and material slab/cap topology from the canonical model; `site/model-view-geometry.js` is the stable view adapter. Exact Z values form group identities; the former eight-decimal grouping could combine distinct Z intervals. The renderer additionally sweeps exact Z slabs per material and unions the footprint at each interval. Horizontal faces come only from differences between adjacent footprints; border lines come from those faces and genuine side corners. This removes internal surfaces and prism edges even when adjacent columns have different Z intervals. Section unions rectangles by material, while Main unions patches by material and surface height, preserving actual steps and material interfaces.

`site/tests/material-boundaries.test.mjs` verifies partition-independent outlines, material identity throughout each cross-section, absence of internal 3D caps, coating volume, holes, separated islands, and render-only ROI clipping. The browser regression samples a continuous substrate row across former Section seams at each viewport/DPR.

`scripts/product-regression.mjs` opens the generated projects through the real project-file input, renders them with Chromium and Three.js, and saves Front/Back, Directional/Conformal, and Etch screenshots. The report includes reopenable `.wafercad` fixtures.

## Boundaries locked by tests

- A completely through-etched trench remains empty at its center, but Conformal may place sidewall material into the empty XY band adjacent to an exposed wall. The coating spans the wall's vertical interval and does not create an unsupported bridge across the void.
- Uncovered slivers narrower than 0.1 nm are treated as numerical partition cracks and healed before Conformal. Intentional trenches wider than that threshold remain physical voids.
- Rounded XY corners are polygonal buffer approximations. Z corners remain piecewise vertical/horizontal, without a normal-offset surface solution.
- WaferCAD does not simulate calibrated transport, shadowing, sticking probability, aspect-ratio-dependent coverage, pinch-off kinetics, chemistry/selectivity ratios, dopant transport, activation, or diffusion. Canonical geometry does support geometric undercut/release and exposed-material-targeted etch with stop-on-next-material behavior. Implant remains a geometric annotation, not a concentration solver.
- XY display-unit changes convert inputs and labels only. They do not recalibrate Z, rescale geometry, or change process results.

Changes to these boundaries require an explicit geometry-contract update and new benchmarks.

The full topology ownership and non-goals are documented in [Process Geometry Kernel v2](PROCESS_GEOMETRY_KERNEL_V2.md).
