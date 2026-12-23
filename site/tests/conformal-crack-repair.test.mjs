import assert from 'node:assert/strict';
import test from 'node:test';
import { loadGeometryKernel } from '../../scripts/process-benchmarks.mjs';
await loadGeometryKernel();
const { applyOperation, createModel, geometryArea } = await import('../model.js');
const { rectMulti } = await import('../vector-geometry.js');
const { validateProcessModel } = await import('../project-schema.js');

test('Conformal does not assign a boolean-retry crack across two valid material owners', () => {
  // Synthetic step geometry, independent of any user project or layout.
  const model = createModel({ shape: 'rect', width: 20, height: 10, thickness: 8 });
  model.regions = [
    { id: 'left', geom: rectMulti(10, 10, -5, 0), stack: [{ layerId: 'base', z0: -4, z1: 4 }] },
    { id: 'right', geom: rectMulti(10, 10, 5, 0), stack: [{ layerId: 'base', z0: -4, z1: 3 }] },
  ];
  validateProcessModel(model);
  const kernel = globalThis.polygonClipping;
  let coverageCalls = 0;
  globalThis.polygonClipping = {
    ...kernel,
    difference(...geometries) {
      const result = kernel.difference(...geometries);
      const coverageQuery =
        geometries.length === 2 &&
        !result.length &&
        Math.abs(geometryArea(geometries[0]) - 200) < 1e-8 &&
        Math.abs(geometryArea(geometries[1]) - 200) < 1e-8;
      if (coverageQuery && ++coverageCalls === 2) {
        // Emulate a sub-grid uncovered-domain artifact only after coating.
        return rectMulti(5e-5, 2, 1, 0);
      }
      return result;
    },
  };
  try {
    const result = applyOperation(model, {
      type: 'add',
      name: 'Coat',
      thickness: 1,
      face: 'front',
      growth: 'conformal',
      area: model.boundary,
    });
    assert.equal(result.changed, true, result.error);
    assert.ok(coverageCalls >= 2, 'The post-coating coverage path was exercised');
    validateProcessModel(model);
    assert.equal(model.layers.length, 2);
    assert.ok(
      model.regions.some((region) =>
        region.stack.some(
          (segment) => segment.layerId === result.layerId && segment.role === 'conformal-sidewall',
        ),
      ),
    );
  } finally {
    globalThis.polygonClipping = kernel;
  }
});

test('real through-holes retain their center and their Base exclusion at any wafer scale', async () => {
  const { baseCoverageState } = await import('../model.js');
  const { pointInMulti, intersection } = await import('../vector-geometry.js');
  const { uncoveredDomain } = await import('../process-topology.js');
  for (const width of [632, 633, 1000, 10000, 100000]) {
    const model = createModel({ shape: 'rect', width, height: width, thickness: 0.1 });
    const side = width === 100000 ? 1 : 0.02;
    const thickness = width === 100000 ? 0.1 : 0.001;
    const hole = rectMulti(side, side);
    const etched = applyOperation(model, { type: 'etch', thickness: 0.1, area: hole });
    assert.equal(etched.changed, true);
    assert.equal(baseCoverageState(model), 'partial');
    const coat = applyOperation(model, {
      type: 'add',
      growth: 'conformal',
      thickness,
      area: model.boundary,
    });
    assert.equal(coat.changed, true, coat.error);
    validateProcessModel(model);
    const remaining = uncoveredDomain(model);
    assert.ok(pointInMulti([0, 0], remaining));
    assert.ok(Math.abs(geometryArea(remaining) - (side - 2 * thickness) ** 2) < 1e-10);
    for (const region of model.regions) {
      if (region.stack.some((s) => s.layerId === 'base')) {
        assert.equal(intersection(region.geom, hole).length, 0, 'No substrate regrowth');
      }
    }
  }
});

test('a through-hole smaller than one ULP of the wafer area still makes Base partial', async () => {
  const { baseCoverageState } = await import('../model.js');
  const { uncoveredDomain } = await import('../process-topology.js');
  for (const side of [0.002, 0.0025]) {
    const model = createModel({ shape: 'rect', width: 300000, height: 300000, thickness: 0.1 });
    assert.equal(baseCoverageState(model), 'full');
    const result = applyOperation(model, {
      type: 'etch',
      thickness: 0.1,
      area: rectMulti(side, side),
    });
    assert.equal(result.changed, true);
    validateProcessModel(model);
    assert.equal(geometryArea(model.regions[0].geom), geometryArea(model.boundary));
    assert.ok(Math.abs(geometryArea(uncoveredDomain(model)) - side ** 2) < 1e-14);
    assert.equal(baseCoverageState(model), 'partial');
  }
});
