import assert from 'node:assert/strict';
import test from 'node:test';
import {
  glbCapGroups,
  glbSidewallGroups,
  glbCapLocalOrigin,
  glbSidewallLocalOrigin,
  glbLocalFloat32Positions,
  glbWorldAtFloat32Precision,
  glbWorldBoundaryPositions,
} from '../glb-export-precision.js';

test('GLB local Float32 positions preserve nanometre features at large wafer coordinates', () => {
  const origin = glbCapLocalOrigin({
    polys: [
      [
        [
          [50000, -50000],
          [50000.001, -50000],
          [50000.001, -49999.999],
        ],
      ],
    ],
    z: 0.0005,
  });
  const points = [50000, -50000, 0.0005, 50000.001, -49999.999, 0.0015];
  const local = glbLocalFloat32Positions(points, origin);
  assert.ok(local[3] > 0 && local[3] < 0.003);
  assert.ok(local[4] > 0 && local[4] < 0.003);
  assert.ok(Math.abs(origin[0] + local[3] - points[3]) < 1e-9);
  assert.ok(Math.abs(origin[1] + local[4] - points[4]) < 1e-9);
  assert.ok(Math.abs(origin[2] + local[5] - points[5]) < 1e-9);
  assert.equal(Math.fround(points[0]), Math.fround(points[3]));
  assert.equal(
    glbWorldAtFloat32Precision(points[3], 0, origin),
    origin[0] + Math.fround(points[3] - origin[0]),
  );
  assert.deepEqual(
    [...glbWorldBoundaryPositions(local, origin)],
    [
      origin[0] + local[0],
      origin[1] + local[1],
      origin[2] + local[2],
      origin[0] + local[3],
      origin[1] + local[4],
      origin[2] + local[5],
    ],
  );
  assert.deepEqual(glbSidewallLocalOrigin([{ p: [50000, -50000], z0: -1 }]), [50000, -50000, -1]);
});

test('the surface plan and wall batches retain two 2 nm features separated by 80 mm', async () => {
  await import('../vendor/polygon-clipping.umd.js');
  const { createModel, applyOperation } = await import('../model.js');
  const { rectMulti, unionGeometries } = await import('../vector-geometry.js');
  const { buildRenderSurfacePlan } = await import('../renderer-geometry.js');
  const model = createModel({ shape: 'rect', width: 100000, height: 100, thickness: 2 });
  const result = applyOperation(model, {
    type: 'add',
    growth: 'direct',
    thickness: 0.1,
    face: 'front',
    area: unionGeometries([-40000, 40000].map((x) => rectMulti(0.002, 1, x, 0))),
  });
  assert.ok(result.changed);
  const plan = buildRenderSurfacePlan(model);
  const caps = plan.caps.filter((cap) => cap.layerId === result.layerId && cap.face === 'front');
  const walls = glbSidewallGroups(plan.sidewalls.filter((part) => part.layerId === result.layerId));
  function checkWidth(points, origin) {
    const x = points.map((point) => glbWorldAtFloat32Precision(point[0], 0, origin));
    assert.ok(Math.abs((Math.max(...x) - Math.min(...x)) * 1000 - 2) < 0.001);
  }
  assert.equal(caps.length, 2);
  for (const cap of caps) checkWidth(cap.polys.flat(2), glbCapLocalOrigin(cap));
  assert.equal(walls.flat().length, 8);
  for (const batch of walls)
    checkWidth(
      batch.flatMap(({ p, q }) => [p, q]),
      glbSidewallLocalOrigin(batch),
    );
});

test('precision grouping retains holes, surface ownership and exact batches', () => {
  const ring = (x) => [
    [x, 1],
    [x + 0.002, 1],
    [x + 0.002, 2],
    [x, 1],
  ];
  const cap = {
    layerId: 'film',
    interfaceLayerId: 'base',
    instanceTranslations: [[0, 0]],
    polys: [[ring(-40000), ring(-39999.9999)], [ring(40000)]],
  };
  const groups = glbCapGroups(cap);
  assert.equal(groups.length, 2);
  assert.deepEqual(
    groups.flatMap((group) => group.polys),
    cap.polys,
  );
  for (const group of groups) {
    assert.equal(group.interfaceLayerId, 'base');
    assert.equal(group.instanceTranslations, cap.instanceTranslations);
  }
  const exact = { polys: [[ring(0)], [ring(1)]] };
  assert.equal(glbCapGroups(exact)[0], exact);
  const rough = { ...cap, appearance: { kind: 'rough' } };
  assert.equal(glbCapGroups(rough)[0], rough);
});
