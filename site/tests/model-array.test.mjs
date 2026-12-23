import assert from 'node:assert/strict';
import test from 'node:test';
import { loadGeometryKernel, projectForBenchmark } from '../../scripts/process-benchmarks.mjs';
await loadGeometryKernel();
const { createModel } = await import('../model.js');
const { rectMulti, pointInMulti, difference } = await import('../vector-geometry.js');
const { ARRAY_MODEL_KERNEL, isArrayModel, resolveArrayModel, translateGeometry } =
  await import('../model-array.js');
const { validateProcessModel, migrateProjectFile } = await import('../project-schema.js');
const { createRectangularGridArrayModel } = await import('../model-array-construction.js');
const { serializeProject, readProjectFile } = await import('../project-io.js');
function twoSites() {
  const leaf = createModel({ shape: 'rect', width: 10, height: 10, thickness: 2 });
  return {
    ...leaf,
    kernel: ARRAY_MODEL_KERNEL,
    width: 20,
    boundary: rectMulti(20, 10),
    regions: [],
    array: {
      version: 1,
      templates: [{ id: 'cell', model: leaf }],
      instances: [
        { id: 'left', templateId: 'cell', x: -5, y: 0 },
        { id: 'right', templateId: 'cell', x: 5, y: 0 },
      ],
    },
  };
}
test('rectangular GRID Recipe Base preserves complete device/background ownership', () => {
  const seed = createModel({ shape: 'rect', width: 0.375, height: 0.375, thickness: 2 });
  const descriptor = {
    kind: 'rect-grid',
    rows: 80,
    columns: 80,
    pitchX: 0.375,
    pitchY: 0.375,
    activeSites: 4725,
  };
  const model = createRectangularGridArrayModel(seed, descriptor);
  validateProcessModel(model);
  assert.equal(model.width, 30);
  assert.equal(model.height, 30);
  assert.equal(model.array.instances.length, 6400);
  assert.equal(model.array.instances.filter((s) => s.role === 'device').length, 4725);
  assert.equal(model.array.instances.filter((s) => s.role === 'background').length, 1675);
  assert.equal(model.array.templates.length, 1);
  assert.deepEqual(model.array.instances[0], {
    id: 'site-0',
    templateId: 'site',
    x: -14.8125,
    y: -14.8125,
    role: 'background',
  });
  assert.deepEqual(model.array.instances[6399], {
    id: 'site-6399',
    templateId: 'site',
    x: 14.8125,
    y: 14.8125,
    role: 'background',
  });
  assert.throws(() => createRectangularGridArrayModel(seed, { ...descriptor, activeSites: 6401 }));
});

test('canonical arrays retain instances and expand only the queried physical area', () => {
  const model = twoSites();
  validateProcessModel(model);
  const local = resolveArrayModel(model, { minX: 1, maxX: 8, minY: -2, maxY: 2 });
  assert.equal(local.regions.length, 1);
  assert.equal(pointInMulti([5, 0], local.regions[0].geom), true);
  assert.deepEqual(model.array.templates[0].model.boundary, rectMulti(10, 10));
  const all = resolveArrayModel(model);
  assert.equal(all.regions.length, 2);
  assert.deepEqual(
    all.regions[0].geom,
    translateGeometry(model.array.templates[0].model.regions[0].geom, -5, 0),
  );
  assert.throws(
    () => resolveArrayModel(model, null, { maxPoints: 9 }),
    /bounded geometry point budget/,
  );
});
test('array schema rejects invalid templates, ownership overlaps, outside domains and nested arrays', () => {
  const source = twoSites();
  for (const mutate of [
    (m) => (m.array.instances[0].templateId = 'missing'),
    (m) => (m.array.instances[1].x = -5),
    (m) => (m.array.instances[1].x = 50),
    (m) => (m.array.instances[1].x = NaN),
    (m) => (m.array.templates[0].model = twoSites()),
    (m) => (m.array.instances[1].id = 'left'),
    (m) => (m.array.templates[0].model.regions[0].stack[0].z1 = -2),
  ]) {
    const bad = structuredClone(source);
    mutate(bad);
    assert.throws(() => validateProcessModel(bad), /Invalid project/);
  }
});
test('normal project IO preserves canonical array definitions without eager expansion', async () => {
  const model = twoSites(),
    p = migrateProjectFile(projectForBenchmark({ model, section: { a: [-9, 0], b: [9, 0] } }));
  const text = serializeProject(p),
    loaded = await readProjectFile({ size: Buffer.byteLength(text), text: async () => text });
  assert.deepEqual(loaded, p);
  assert.equal(loaded.model.regions.length, 0);
  assert.equal(loaded.model.array.templates[0].model.regions.length, 1);
});

const modelApi = await import('../model.js');
const { applyOperation, cloneModel } = modelApi;
const { applyArrayOperation } = await import('../model-array-process.js');
const { resolveQualitativeDopantRegion } = await import('../dopant-regions.js');
const { applyAdvancedProcessOperation } = await import('../advanced-process-operations.js');
const vector = await import('../vector-geometry.js');
const { buildRenderSurfacePlan } = await import('../renderer-geometry.js');

function applyLiftOffViaWorker(model, params) {
  return applyArrayOperation(
    model,
    params,
    (candidate, localParams) =>
      applyAdvancedProcessOperation(candidate, localParams, localParams.area, modelApi, vector) ??
      applyOperation(candidate, localParams),
  );
}
function physicalAt(m, point) {
  return m.regions
    .filter((r) => pointInMulti(point, r.geom))
    .flatMap((r) => r.stack.map((s) => [s.layerId, s.z0, s.z1, s.role || null]));
}
test('array Apply uses copy on write, shared global IDs and atomic failure', () => {
  const source = twoSites(),
    before = cloneModel(source);
  const result = applyOperation(source, {
    type: 'add',
    name: 'Local film',
    thickness: 0.01,
    area: rectMulti(4, 4, -5, 0),
  });
  assert.equal(result.changed, true);
  validateProcessModel(source);
  const resolved = resolveArrayModel(source);
  assert.equal(physicalAt(resolved, [-5, 0]).length, 2);
  assert.equal(physicalAt(resolved, [5, 0]).length, 1);
  assert.deepEqual(before.array.templates[0].model.regions[0].stack, [
    { layerId: 'base', z0: -1, z1: 1 },
  ]);
  const saved = cloneModel(source);
  assert.throws(() =>
    applyArrayOperation(
      source,
      { type: 'add', growth: 'conformal', thickness: 0.1, area: source.boundary },
      () => {
        throw new Error('reject');
      },
    ),
  );
  assert.deepEqual(source, saved);
});
test('conformal crosses instance seams with the same physical result as the ordinary kernel', () => {
  const array = twoSites(),
    normal = resolveArrayModel(array);
  const island = { type: 'add', name: 'Step across seam', thickness: 0.5, area: rectMulti(4, 6) };
  assert.equal(applyOperation(array, island).changed, true);
  assert.equal(applyOperation(normal, island).changed, true);
  const film = {
    type: 'add',
    name: 'Conformal',
    growth: 'conformal',
    thickness: 0.1,
    area: normal.boundary,
  };
  assert.equal(applyOperation(array, film).changed, true);
  assert.equal(applyOperation(normal, film).changed, true);
  validateProcessModel(array);
  const resolved = resolveArrayModel(array);
  for (const x of [-8, -2.2, -2.05, -1, 0.25, 1, 2.05, 2.2, 8])
    for (const y of [-4, -3.05, -2, 0, 2, 3.05, 4])
      assert.deepEqual(physicalAt(resolved, [x, y]), physicalAt(normal, [x, y]), `${x},${y}`);
});
test('array rendering removes instance seams and preserves actual exterior walls', () => {
  const array = twoSites();
  const plan = buildRenderSurfacePlan(array);
  const walls = plan.sidewalls.flatMap((group) =>
    (group.parts || [group]).flatMap((w) =>
      (group.instanceTranslations || [[0, 0]]).map(([x, y]) => ({
        ...w,
        p: [w.p[0] + x, w.p[1] + y],
        q: [w.q[0] + x, w.q[1] + y],
      })),
    ),
  );
  assert.equal(walls.filter((w) => w.p[0] === 0 && w.q[0] === 0).length, 0);
  const area = walls.reduce(
    (sum, w) => sum + Math.hypot(w.q[0] - w.p[0], w.q[1] - w.p[1]) * (w.z1 - w.z0),
    0,
  );
  assert.equal(area, 120);
});
test('array exterior borders inherit topology creases, not collinear polygon sampling vertices', () => {
  const model = twoSites();
  const leaf = model.array.templates[0].model;
  const original = leaf.boundary[0][0];
  const subdivided = [];
  for (let index = 0; index < original.length - 1; index++) {
    const a = original[index],
      b = original[index + 1];
    subdivided.push(a, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
  }
  subdivided.push(subdivided[0]);
  leaf.boundary = [[subdivided]];
  leaf.regions[0].geom = leaf.boundary;
  const plan = buildRenderSurfacePlan(model);
  const vertical = plan.borderLines.filter(
    ([a, b]) =>
      Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9 && Math.abs(a[2] - b[2]) > 1e-9,
  );
  for (const x of [-10, 0, 10])
    assert.equal(vertical.filter(([a]) => a[0] === x && a[1] === 0).length, 0);
  for (const x of [-10, 10])
    for (const y of [-5, 5])
      assert.ok(
        vertical.some(([a]) => a[0] === x && a[1] === y),
        `real wafer corner ${x},${y} must remain`,
      );
  assert.equal(
    vertical.some(([a]) => a[0] === 0 && Math.abs(a[1]) < 5),
    false,
    'internal array instance seam cannot produce a vertical outline',
  );
});
test('array border matches resolved physical vertical edges across a partial-height step', () => {
  const array = twoSites();
  applyOperation(array, { type: 'etch', thickness: 0.5, area: rectMulti(10, 10, 5, 0) });
  const vertical = (plan) => {
    const byPoint = new Map();
    for (const [a, b] of plan.borderLines) {
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) > 1e-9 || Math.abs(a[2] - b[2]) < 1e-9) continue;
      const key = [a[0], a[1]].join(',');
      if (!byPoint.has(key)) byPoint.set(key, []);
      byPoint.get(key).push([Math.min(a[2], b[2]), Math.max(a[2], b[2])]);
    }
    return [...byPoint]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([point, intervals]) => {
        intervals.sort(([a], [b]) => a - b);
        const merged = [];
        for (const [lo, hi] of intervals) {
          if (merged.length && lo <= merged.at(-1)[1] + 1e-9)
            merged.at(-1)[1] = Math.max(hi, merged.at(-1)[1]);
          else merged.push([lo, hi]);
        }
        return [point, merged];
      });
  };
  assert.deepEqual(
    vertical(buildRenderSurfacePlan(array)),
    vertical(buildRenderSurfacePlan(resolveArrayModel(array))),
    'array seams cannot introduce vertical edges absent from physical topology',
  );
});
test('array external Border matches resolved Process Topology at heterogeneous junctions', () => {
  const normalizedVertical = (model, clip = null) => {
    const locations = new Map();
    for (const [a, b] of buildRenderSurfacePlan(model, clip).borderLines) {
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) > 1e-7 || Math.abs(a[2] - b[2]) <= 1e-7) continue;
      const key = [a[0], a[1]].map((value) => value.toFixed(6)).join(',');
      if (!locations.has(key)) locations.set(key, []);
      locations.get(key).push([Math.min(a[2], b[2]), Math.max(a[2], b[2])]);
    }
    return [...locations]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([point, spans]) => {
        spans.sort(([a], [b]) => a - b);
        const merged = [];
        for (const [low, high] of spans) {
          if (merged.length && low <= merged.at(-1)[1] + 1e-7)
            merged.at(-1)[1] = Math.max(merged.at(-1)[1], high);
          else merged.push([low, high]);
        }
        return [
          point,
          merged.map(([low, high]) => [Number(low.toFixed(6)), Number(high.toFixed(6))]),
        ];
      });
  };
  const scenarios = [
    [
      'partial overlap after etch',
      [
        { type: 'add', name: 'Film', thickness: 0.5, area: rectMulti(14, 9) },
        { type: 'etch', thickness: 0.2, area: rectMulti(8, 10, -4, 0) },
      ],
    ],
    [
      'multilevel junction',
      [
        { type: 'add', name: 'Film', thickness: 0.5, area: rectMulti(12, 10) },
        { type: 'etch', thickness: 0.3, area: rectMulti(10, 10, 5, 0) },
        { type: 'add', name: 'Pad', thickness: 0.4, area: rectMulti(3, 3) },
      ],
    ],
    [
      'different materials at boundary',
      [
        { type: 'add', name: 'A', thickness: 0.3, area: rectMulti(10, 10, -5, 0) },
        { type: 'add', name: 'B', thickness: 0.2, area: rectMulti(10, 10, 5, 0) },
      ],
    ],
    [
      'interlocking material junctions',
      [
        { type: 'add', name: 'A', thickness: 0.4, area: rectMulti(3, 3, -1.5, 1) },
        { type: 'add', name: 'B', thickness: 0.4, area: rectMulti(3, 3, 1.5, -1) },
      ],
    ],
  ];
  for (const [name, operations] of scenarios) {
    const model = twoSites();
    for (const operation of operations)
      assert.equal(applyOperation(model, operation).changed, true, name);
    validateProcessModel(model);
    const expanded = resolveArrayModel(model);
    assert.deepEqual(normalizedVertical(model), normalizedVertical(expanded), name);
    const clip = rectMulti(4, 8);
    assert.deepEqual(
      normalizedVertical(model, clip),
      normalizedVertical(expanded, clip),
      `${name}: ROI`,
    );
  }
});
test('10x8 mask-driven array keeps 324 physical corner spans without tile seams', () => {
  const cell = createModel({ shape: 'rect', width: 10, height: 10, thickness: 2 });
  const model = createRectangularGridArrayModel(cell, {
    kind: 'rect-grid',
    rows: 10,
    columns: 8,
    pitchX: 10,
    pitchY: 10,
    activeSites: 80,
  });
  const islands = model.array.instances.flatMap((part) => rectMulti(6, 6, part.x, part.y));
  assert.equal(
    applyOperation(model, { type: 'add', name: 'Islands', thickness: 1, area: islands }).changed,
    true,
  );
  const plan = buildRenderSurfacePlan(model);
  const vertical = plan.borderLines.filter(
    ([a, b]) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-9 && Math.abs(a[2] - b[2]) > 1e-9,
  );
  const signature = ([a, b]) => [a[0], a[1], Math.min(a[2], b[2]), Math.max(a[2], b[2])].join(',');
  const actual = new Set(vertical.map(signature));
  const expected = new Set();
  for (const part of model.array.instances)
    for (const dx of [-3, 3])
      for (const dy of [-3, 3]) expected.add([part.x + dx, part.y + dy, 1, 2].join(','));
  for (const x of [-40, 40]) for (const y of [-50, 50]) expected.add([x, y, -1, 1].join(','));
  assert.equal(plan.arrayInstances, 80);
  assert.equal(vertical.length, 324, 'duplicated or segmented walls cannot add vertical lines');
  assert.deepEqual(actual, expected, 'only the 80 island corners and 4 wafer corners are physical');
});
test('array transfer uses one global plane across different site heights', () => {
  const m = twoSites();
  applyOperation(m, {
    type: 'add',
    name: 'Tall left',
    thickness: 2,
    area: rectMulti(10, 10, -5, 0),
  });
  const result = applyArrayOperation(
    m,
    { type: 'add', growth: 'transfer', name: 'Wafer laminate', thickness: 0.1, area: m.boundary },
    (leaf, params) => applyAdvancedProcessOperation(leaf, params, params.area, modelApi, vector),
  );
  assert.equal(result.changed, true);
  validateProcessModel(m);
  const resolved = resolveArrayModel(m);
  for (const x of [-5, 5])
    assert.deepEqual(physicalAt(resolved, [x, 0]).at(-1).slice(1, 3), [3, 3.1]);
});
test('array follow-surface transfer stays local across site heights and matches ordinary geometry', () => {
  const array = twoSites(),
    normal = resolveArrayModel(array);
  const tallLeft = {
    type: 'add',
    name: 'Tall left',
    thickness: 2,
    area: rectMulti(10, 10, -5, 0),
  };
  assert.equal(applyOperation(array, tallLeft).changed, true);
  assert.equal(applyOperation(normal, tallLeft).changed, true);

  const front = {
    type: 'add',
    growth: 'transfer',
    transferMode: 'follow',
    name: 'Front follow laminate',
    thickness: 0.1,
    face: 'front',
    area: array.boundary,
  };
  assert.equal(applyOperation(array, front).changed, true);
  assert.equal(applyOperation(normal, front).changed, true);
  validateProcessModel(array);

  let resolved = resolveArrayModel(array);
  assert.deepEqual(physicalAt(resolved, [-5, 0]), physicalAt(normal, [-5, 0]));
  assert.deepEqual(physicalAt(resolved, [5, 0]), physicalAt(normal, [5, 0]));
  assert.deepEqual(physicalAt(resolved, [-5, 0]).at(-1).slice(1, 3), [3, 3.1]);
  assert.deepEqual(physicalAt(resolved, [5, 0]).at(-1).slice(1, 3), [1, 1.1]);

  const back = {
    type: 'add',
    growth: 'transfer',
    transferMode: 'follow',
    name: 'Back follow laminate',
    thickness: 0.05,
    face: 'back',
    area: array.boundary,
  };
  assert.equal(applyOperation(array, back).changed, true);
  assert.equal(applyOperation(normal, back).changed, true);
  validateProcessModel(array);
  resolved = resolveArrayModel(array);
  for (const x of [-5, 5])
    assert.deepEqual(
      physicalAt(resolved, [x, 0]),
      physicalAt(normal, [x, 0]),
      `follow transfer at ${x}`,
    );
});

const { sectionColumns } = await import('../model-view-geometry.js');
const { roughProfileOffsetAtPoint } = await import('../surface-rendering.js');
const { prepareProjectForWorkspaceStorage, expandProjectStorage } =
  await import('../project-io.js');
test('array profiles retain their physical local frame in Section and resolved geometry', () => {
  const m = twoSites();
  const surface = {
    kind: 'rough',
    meanHeight: 0.1,
    featureSize: 1,
    featureCv: 0,
    heightCv: 0,
    morphology: 'pyramid',
    polarity: 'normal',
    seed: 7,
  };
  applyOperation(m, { type: 'etch', thickness: 0.2, surface, area: m.boundary });
  validateProcessModel(m);
  const columns = sectionColumns(m, [-9, 0], [9, 0]);
  const local = m.array.templates[0].model.regions[0].stack[0].frontSurface;
  const world = columns.find((c) => c.t0 < 0.2 && c.t1 > 0.2).stack[0].frontSurface;
  assert.equal(
    roughProfileOffsetAtPoint(-5.5, 0.125, world),
    roughProfileOffsetAtPoint(-0.5, 0.125, local),
  );
  const resolved = resolveArrayModel(m);
  validateProcessModel(resolved);
  assert.equal(
    roughProfileOffsetAtPoint(-5.5, 0.125, resolved.regions[0].stack[0].frontSurface),
    roughProfileOffsetAtPoint(-0.5, 0.125, local),
  );
});

test('array sidewall rough profiles reference parent caps after template grouping and substrate consolidation', () => {
  const model = twoSites();
  applyOperation(model, { type: 'add', name: 'Film', thickness: 0.4, area: model.boundary });
  for (const [seed, x] of [
    [11, -5],
    [22, 5],
  ]) {
    applyOperation(model, {
      type: 'etch',
      thickness: 0.2,
      area: rectMulti(10, 10, x, 0),
      surface: {
        kind: 'rough',
        morphology: 'pyramid',
        polarity: 'normal',
        featureSize: 0.5,
        meanHeight: 0.1,
        featureCv: 0,
        heightCv: 0,
        seed,
      },
    });
  }
  validateProcessModel(model);
  const before = structuredClone(model),
    plan = buildRenderSurfacePlan(model),
    parts = plan.sidewalls.flatMap((wall) => wall.parts || [wall]),
    roughSurfaces = parts.flatMap((part) => [part.lowerSurface, part.upperSurface]).filter(Boolean);
  assert.ok(plan.sidewalls.some((wall) => wall.parts?.length));
  assert.ok(roughSurfaces.some((surface) => surface.appearance.seed === 11));
  assert.ok(roughSurfaces.some((surface) => surface.appearance.seed === 22));
  for (const surface of roughSurfaces) {
    const cap = plan.caps[surface.capIndex];
    assert.ok(cap, 'leaf-local cap indices must be remapped to the final parent cap array');
    assert.deepEqual(cap.appearance, surface.appearance);
    assert.ok(cap.sidewallBoundaryIntervals.length);
  }
  assert.deepEqual(model, before, 'array render metadata cannot alter canonical geometry');
});
test('lossless workspace arrays share template dictionaries and reject invalid v4 references', () => {
  const m = twoSites();
  for (const i of m.array.instances) i.x += 0.000001;
  m.boundary = translateGeometry(m.boundary, 0.000001, 0);
  const p = projectForBenchmark({ model: m, section: { a: [-9, 0], b: [9, 0] } });
  const stored = prepareProjectForWorkspaceStorage(p);
  assert.equal(stored.storage.encoding, 'shared-assets-v4');
  assert.deepEqual(expandProjectStorage(structuredClone(stored)), p);
  const bad = structuredClone(stored);
  bad.model.array.instancesRef = 99999;
  assert.throws(() => expandProjectStorage(bad), /array instance dictionary reference/);
  const recursive = structuredClone(stored);
  recursive.model.array.templates[0].modelRef = 'project';
  assert.throws(() => validateProcessModel(expandProjectStorage(recursive).model), /non-nested/);
});
test('strict array ownership rejects missing cells and revalidates mutated geometry in the next call', () => {
  const m = twoSites();
  m.array.instances.pop();
  assert.throws(() => validateProcessModel(m), /complete physical model domain/);
  const source = twoSites();
  validateProcessModel(source);
  source.array.instances[1].x = 5.001;
  assert.throws(() => validateProcessModel(source), /outside/);
});

test('array back-face Conformal, planarize, isotropic and undercut match ordinary physical working sets', () => {
  const apply = (m, params) =>
    isArrayModel(m)
      ? applyArrayOperation(
          m,
          params,
          (leaf, p) =>
            applyAdvancedProcessOperation(leaf, p, p.area, modelApi, vector) ??
            applyOperation(leaf, p),
        )
      : (applyAdvancedProcessOperation(m, params, params.area, modelApi, vector) ??
        applyOperation(m, params));
  for (const scenario of ['back-conformal', 'planarize', 'isotropic', 'undercut']) {
    const array = twoSites(),
      normal = resolveArrayModel(array);
    const seed = {
      type: 'add',
      name: 'Seed',
      face: scenario === 'back-conformal' ? 'back' : 'front',
      thickness: 0.5,
      area: rectMulti(6, 6),
    };
    assert.equal(apply(array, seed).changed, true);
    assert.equal(apply(normal, seed).changed, true);
    const seedId = normal.layers.at(-1).id;
    const params =
      scenario === 'back-conformal'
        ? {
            type: 'add',
            name: 'Back film',
            face: 'back',
            growth: 'conformal',
            thickness: 0.1,
            area: normal.boundary,
          }
        : scenario === 'planarize'
          ? {
              type: 'etch',
              etchProfile: 'planarize',
              targetZ: 1.2,
              thickness: 1.2,
              area: normal.boundary,
            }
          : {
              type: 'etch',
              etchProfile: scenario,
              etchTargetLayerIds: [seedId],
              thickness: 0.1,
              area: rectMulti(2, 8, 2.5, 0),
            };
    const a = apply(array, params),
      b = apply(normal, params);
    assert.equal(a.changed, b.changed, scenario);
    assert.equal(a.changed, true, scenario + ': ' + a.error);
    validateProcessModel(array);
    const resolved = resolveArrayModel(array);
    for (const x of [-8, -3.2, -2.8, -1, 0.2, 1.6, 2.4, 2.8, 3.2, 8])
      for (const y of [-4, -2.5, 0.25, 2.5, 4])
        assert.deepEqual(
          physicalAt(resolved, [x, y]),
          physicalAt(normal, [x, y]),
          `${scenario} at ${x},${y}`,
        );
  }
});
test('array implant and electrical annotations preserve local host depths and global identities', () => {
  const array = twoSites(),
    normal = resolveArrayModel(array);
  for (const type of ['implant', 'electrical']) {
    const params = {
      type,
      name: type,
      thickness: 0.2,
      tilt: 15,
      area: rectMulti(12, 6),
      electricalRegionType: 'n-type',
      electricalRegionSource: 'doped',
    };
    assert.equal(applyOperation(array, params).changed, true);
    assert.equal(applyOperation(normal, params).changed, true);
    validateProcessModel(array);
    const resolved = resolveArrayModel(array),
      key = type === 'implant' ? 'implants' : 'electricalRegions';
    assert.equal(resolved[key].length, 1);
    assert.equal(resolved[key][0].id, normal[key][0].id);
    for (const point of [
      [-4, 1],
      [4, 1],
      [-8, 1],
      [8, 1],
    ]) {
      const at = (m) =>
        m[key][0].patches.filter((p) => pointInMulti(point, p.geom)).map(({ geom, ...p }) => p);
      assert.deepEqual(at(resolved), at(normal), `${type} at ${point}`);
    }
  }
});
test('a changed neighboring site rebuilds its own seam context while unchanged repeat sites still share', () => {
  const m = twoSites();
  applyOperation(m, { type: 'add', name: 'Left', thickness: 0.5, area: rectMulti(2, 4, -0.5, 0) });
  const normal = resolveArrayModel(m);
  const params = {
    type: 'add',
    name: 'Coat',
    growth: 'conformal',
    thickness: 0.1,
    area: m.boundary,
  };
  assert.equal(applyOperation(m, params).changed, true);
  assert.equal(applyOperation(normal, params).changed, true);
  const resolved = resolveArrayModel(m);
  for (const x of [-1.55, -1, 0.1, 0.55, 5])
    assert.deepEqual(physicalAt(resolved, [x, 0.1]), physicalAt(normal, [x, 0.1]));
});

test('array Lift-off safely skips PMMA-free instances and preserves the untouched metal', () => {
  const source = twoSites();
  const resist = applyOperation(source, {
    type: 'add',
    name: 'PMMA',
    thickness: 0.2,
    area: rectMulti(10, 10, -5, 0),
    face: 'front',
  });
  assert.equal(resist.changed, true);
  const cr = applyOperation(source, {
    type: 'add',
    name: 'Cr',
    thickness: 0.03,
    area: source.boundary,
    face: 'front',
  });
  const result = applyLiftOffViaWorker(source, {
    type: 'liftoff',
    sacrificialLayerId: resist.layerId,
    face: 'front',
    area: source.boundary,
  });
  assert.equal(result.changed, true, result.error);
  validateProcessModel(source);
  const final = resolveArrayModel(source);
  assert.deepEqual(physicalAt(final, [-5, 0]), [['base', -1, 1, null]]);
  assert.deepEqual(physicalAt(final, [5, 0]), [
    ['base', -1, 1, null],
    [cr.layerId, 1, 1.03, null],
  ]);
  assert.equal(source.array.instances.length, 2);
  assert.equal(source.kernel, ARRAY_MODEL_KERNEL);
});

test('array Lift-off rejects invalid sacrificial IDs without changing any template', () => {
  const source = twoSites();
  const saved = cloneModel(source);
  assert.throws(
    () =>
      applyLiftOffViaWorker(source, {
        type: 'liftoff',
        sacrificialLayerId: 'missing',
        face: 'front',
        area: source.boundary,
      }),
    /sacrificial layer/,
  );
  assert.deepEqual(source, saved);
});

test('array Implant commits translated qualitative doping atomically across both cells', () => {
  const model = twoSites();
  const before = structuredClone(model);
  assert.throws(
    () =>
      modelApi.applyOperation(model, {
        type: 'implant',
        name: 'Invalid material host',
        thickness: 0.2,
        depthStart: 0,
        face: 'front',
        area: rectMulti(20, 10),
        dopantPolarity: 'donor',
        dopantRole: 'body',
        dopantHostLayerId: 'not-a-layer',
      }),
    /Invalid qualitative dopant polarity, role or host material/,
  );
  assert.deepEqual(model, before, 'Invalid Implant cannot write partial dopant data');
  const result = modelApi.applyOperation(model, {
    type: 'implant',
    name: 'Two site donor marker',
    thickness: 0.2,
    depthStart: 0,
    face: 'front',
    area: rectMulti(20, 10),
    dopantPolarity: 'donor',
    dopantRole: 'body',
    dopantHostLayerId: 'base',
  });
  assert.equal(result.changed, true);
  validateProcessModel(model);
  assert.equal(model.dopantRegions.length, 1);
  const fragments = resolveQualitativeDopantRegion(model, model.dopantRegions[0], vector);
  assert.ok(fragments.length >= 2);
  assert.ok(fragments.some((fragment) => pointInMulti([-5, 0], fragment.geom)));
  assert.ok(fragments.some((fragment) => pointInMulti([5, 0], fragment.geom)));
  for (const template of model.array.templates) {
    assert.equal(template.model.dopantRegions?.length || 0, 0);
  }
});

test('native array local Draw Mask is repeated without touching background sites', async () => {
  const { attachArrayMaskQuery } = await import('../mask-instance-index.js');
  const { localGeometry } = await import('../model-array-context.js');
  const { arrayParts } = await import('../model-array.js');
  const base = twoSites();
  const localMask = rectMulti(0.4, 0.8, 1, -2);
  const area = attachArrayMaskQuery(structuredClone(base.boundary), {
    index: null,
    mode: 'mask',
    boundary: base.boundary,
    limiter: null,
    templateGeometry: localMask,
  });
  for (const part of arrayParts(base)) {
    const world = translateGeometry(part.model.boundary, part.x, part.y);
    const result = localGeometry(area, part, world);
    assert.equal(difference(result, localMask).length, 0);
    assert.equal(difference(localMask, result).length, 0);
  }
  const inverse = attachArrayMaskQuery(structuredClone(base.boundary), {
    index: null,
    mode: 'invert',
    boundary: base.boundary,
    limiter: null,
    templateGeometry: localMask,
  });
  for (const part of arrayParts(base)) {
    const world = translateGeometry(part.model.boundary, part.x, part.y);
    const result = localGeometry(inverse, part, world);
    assert.equal(pointInMulti([1, -2], result), false);
    assert.equal(pointInMulti([3, 0], result), true);
  }
});

test('Lift-off across a continuous bridge fails atomically even at an exact instance seam', () => {
  for (const face of ['front', 'back']) {
    const model = twoSites();
    const pmma = applyOperation(model, {
      type: 'add',
      name: 'PMMA',
      face,
      thickness: 0.2,
      area: model.boundary,
    });
    assert.equal(pmma.changed, true);
    const cr = applyOperation(model, {
      type: 'add',
      name: 'Cr',
      face,
      thickness: 0.03,
      area: model.boundary,
    });
    assert.equal(cr.changed, true);
    const before = cloneModel(model);
    const params = {
      type: 'liftoff',
      face,
      sacrificialLayerId: pmma.layerId,
      area: rectMulti(10, 10, -5),
    };
    const plain = resolveArrayModel(model);
    const expected = applyAdvancedProcessOperation(plain, params, params.area, modelApi, vector);
    assert.equal(expected.changed, false);
    assert.match(expected.error, /bridging/);
    const result = applyLiftOffViaWorker(model, params);
    assert.deepEqual(result, expected);
    assert.deepEqual(model, before);
    assert.equal(applyLiftOffViaWorker(model, { ...params, area: model.boundary }).changed, true);
    validateProcessModel(model);
  }
});

test('repeated Draw release sees seeds in adjacent devices including across a background seam', async () => {
  const { attachArrayMaskQuery } = await import('../mask-instance-index.js');
  for (const background of [false, true]) {
    const model = twoSites();
    if (background) model.array.instances[1].role = 'background';
    const film = applyOperation(model, {
      type: 'add',
      name: 'Oxide',
      thickness: 0.2,
      area: model.boundary,
    });
    assert.equal(film.changed, true);
    const plain = resolveArrayModel(model);
    const seeds = [rectMulti(0.2, 2, -0.3)];
    if (!background) seeds.push(rectMulti(0.2, 2, 9.7));
    const params = {
      type: 'etch',
      etchProfile: 'undercut',
      etchTargetLayerIds: [film.layerId],
      thickness: 1,
    };
    const area = attachArrayMaskQuery(structuredClone(model.boundary), {
      mode: 'mask',
      boundary: model.boundary,
      templateGeometry: rectMulti(0.2, 2, 4.7),
    });
    assert.equal(
      applyAdvancedProcessOperation(plain, params, vector.unionGeometries(seeds), modelApi, vector)
        .changed,
      true,
    );
    const result = applyArrayOperation(model, { ...params, area }, (leaf, p) =>
      applyAdvancedProcessOperation(leaf, p, p.area, modelApi, vector),
    );
    assert.equal(result.changed, true, result.error);
    validateProcessModel(model);
    const expanded = resolveArrayModel(model);
    for (const x of [-0.5, 0.5, 1.5, 9.5]) {
      assert.deepEqual(physicalAt(expanded, [x, 0]), physicalAt(plain, [x, 0]));
    }
    assert.equal(physicalAt(expanded, [0.5, 0]).length, 1);
    assert.equal(physicalAt(expanded, [1.5, 0]).length, 2);
  }
});
