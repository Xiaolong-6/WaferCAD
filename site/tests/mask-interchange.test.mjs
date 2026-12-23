import assert from 'node:assert/strict';
import test from 'node:test';
import { loadGeometryKernel, projectForBenchmark } from '../../scripts/process-benchmarks.mjs';

await loadGeometryKernel();
const { createModel } = await import('../model.js');
const { createMaskBrowserController } = await import('../controllers/mask-browser-controller.js');
const { createSelectionGeometry } = await import('../selection-geometry.js');
const { collectMaskExportElements, serializeGDS, serializeOASIS } =
  await import('../layout-export.js');
const { parseLayoutFile } = await import('../layout-io.js');
const { pointInMulti, rectMulti } = await import('../vector-geometry.js');
const { migrateProjectFile } = await import('../project-schema.js');
const { serializeProject, readProjectFile } = await import('../project-io.js');
const { compileMaskInstanceIndex, attachArrayMaskQuery } =
  await import('../mask-instance-index.js');
const { localGeometry } = await import('../model-array-context.js');

const transform = { x: 0, y: 0, scale: 1, rotation: 0 };
const combine = (...parts) => Uint8Array.from(parts.flatMap((part) => Array.from(part)));
function records(bytes) {
  const view = new DataView(bytes.buffer);
  const items = [];
  for (let offset = 0; offset < bytes.length; offset += view.getUint16(offset)) {
    assert.ok(view.getUint16(offset) >= 4);
    items.push({ type: bytes[offset + 2], offset });
  }
  return items;
}
// Hand-written SREF, STRANS, MAG and XY records. The test does not use
// WaferCAD's importer to infer expected physical endpoints or widths.
function reference(name, x, magnify = false) {
  const pos = new Uint8Array(8);
  new DataView(pos.buffer).setInt32(0, x * 10000);
  const mag = magnify ? [0, 6, 0x1a, 1, 0, 0, 0, 12, 0x1b, 5, 0x41, 0x20, 0, 0, 0, 0, 0, 0] : [];
  return combine(
    [0, 4, 0x0a, 0, 0, 6, 0x12, 6, name.charCodeAt(0), 0],
    mag,
    [0, 12, 0x10, 3],
    pos,
    [0, 4, 0x11, 0],
  );
}
function parent(cellName, ...refs) {
  const empty = serializeGDS([], { cellName });
  const first = records(empty).find((r) => r.type === 5).offset;
  return combine(empty.slice(first, -8), ...refs, empty.slice(-8, -4));
}
async function loadHierarchy(leaf, ...parents) {
  const input = combine(leaf.slice(0, -4), ...parents, leaf.slice(-4));
  return parseLayoutFile(input.buffer, 'fixture.gds');
}
function selectedArea(layout, selectedElement = () => true) {
  const model = createModel({ shape: 'rect', width: 100, height: 100, thickness: 2 });
  const selection = createSelectionGeometry({
    getState: () => ({ model, layout, maskSourceMode: 'file', maskTransform: transform }),
    selectedElement,
    maskPoint: (p) => p,
  });
  return selection.operationAreaGeometry('mask');
}

test('reused child belongs only to its selected parent branch after import, save and export', async () => {
  const leaf = serializeGDS(
    [{ kind: 'polygon', layer: 1, datatype: 0, points: rectMulti(2, 2)[0][0] }],
    { cellName: 'C' },
  );
  const imported = await loadHierarchy(
    leaf,
    parent('A', reference('C', 0)),
    parent('B', reference('C', 0)),
    parent('TOP', reference('A', -20), reference('B', 20)),
  );
  let layout = imported.layout,
    active = 'TOP';
  const browser = createMaskBrowserController({
    root: {},
    getLayout: () => layout,
    getActiveCell: () => active,
    getSelectedLayerKeys: () => new Set(['1|0']),
    layerKey: (a, b) => a + '|' + b,
  });
  layout.hierarchy = browser.hierarchyFromParsed(imported.parsed);
  const model = createModel({ shape: 'rect', width: 100, height: 100, thickness: 2 });
  const project = migrateProjectFile({
    ...projectForBenchmark({ model, section: { a: [-40, 0], b: [40, 0] } }),
    layout,
    activeCell: 'A',
    selectedLayerKeys: ['1|0'],
  });
  const serialized = serializeProject(project);
  const reopened = await readProjectFile({
    size: Buffer.byteLength(serialized),
    text: async () => serialized,
  });
  for (layout of [imported.layout, reopened.layout]) {
    for (active of ['TOP', 'A', 'B', 'C']) {
      const expected = active === 'A' ? [-20] : active === 'B' ? [20] : [-20, 20];
      const centers = (area) => [-20, 20].filter((x) => pointInMulti([x, 0], area));
      assert.deepEqual(centers(selectedArea(layout, browser.selectedElement)), expected, active);
      const exported = collectMaskExportElements({ layout, selectedCells: [active] });
      assert.deepEqual(centers(selectedArea(exported)), expected, active);
    }
  }
});

const wire = {
  kind: 'path',
  layer: 1,
  datatype: 0,
  width: 2,
  points: [
    [0, 0],
    [10, 0],
  ],
};
test('absolute GDS WIDTH is invariant under MAG while relative WIDTH follows its parent', async () => {
  for (const absolute of [true, false]) {
    const leaf = serializeGDS([wire], { cellName: 'C' });
    const offset = records(leaf).find((r) => r.type === 0x0f).offset + 4;
    new DataView(leaf.buffer).setInt32(offset, absolute ? -20000 : 20000);
    const { layout } = await loadHierarchy(leaf, parent('TOP', reference('C', 0, true)));
    const [path] = layout.elements;
    assert.equal(path.width, absolute ? 2 : 4);
    assert.deepEqual(path.points, [
      [0, 0],
      [20, 0],
    ]);
    const flat = serializeGDS(collectMaskExportElements({ layout }).elements);
    const word = records(flat).find((r) => r.type === 0x0f).offset + 4;
    assert.equal(new DataView(flat.buffer).getInt32(word), absolute ? -20000 : 40000);
  }
});

test('GDS PATHTYPE separates flush, round and square caps in Process, array templates, GDS and OASIS', async () => {
  const check = (area, type) => {
    assert.equal(pointInMulti([5, 0], area), true);
    assert.equal(pointInMulti([-0.5, 0], area), type !== 0);
    assert.equal(pointInMulti([-0.9, 0.9], area), type === 2);
    assert.equal(pointInMulti([10.9, 0.9], area), type === 2);
  };
  for (const type of [0, 1, 2]) {
    const bytes = serializeGDS([{ ...wire, pathType: type }]);
    const word = records(bytes).find((r) => r.type === 0x21).offset + 4;
    assert.equal(new DataView(bytes.buffer).getInt16(word), type);
    const { layout } = await parseLayoutFile(bytes.buffer, 'end.gds');
    check(selectedArea(layout), type);
    const index = compileMaskInstanceIndex(layout.elements);
    const boundary = rectMulti(100, 100);
    const query = attachArrayMaskQuery(boundary, { index, mode: 'mask', boundary });
    check(localGeometry(query, { x: 0, y: 0 }, boundary), type);
    const { elements } = collectMaskExportElements({ layout });
    for (const encode of [serializeGDS, serializeOASIS]) {
      const result = await parseLayoutFile(encode(elements).buffer);
      check(selectedArea(result.layout), type);
    }
  }
});
