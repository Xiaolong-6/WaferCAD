import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const vendorSource = readFileSync(
  new URL('../vendor/polygon-clipping.umd.js', import.meta.url),
  'utf8',
);
const commonJsModule = { exports: {} };
new Function('module', 'exports', vendorSource)(commonJsModule, commonJsModule.exports);
globalThis.polygonClipping = commonJsModule.exports;
globalThis.Option ??= class Option {
  constructor(textContent = '', value = '') {
    this.textContent = textContent;
    this.value = value;
  }
};

const { createModel } = await import('../model.js');
const { createProcessPanelController } = await import('../controllers/process-panel-controller.js');
const { applyContinuousRelease } = await import('../continuous-etch-process.js');
const { validateContinuousEtchModel, attachContinuousEtchModel } =
  await import('../continuous-etch-model.js');

function fakeElement(id, value = '') {
  return {
    id,
    value,
    disabled: false,
    dataset: {},
    textContent: '',
    options: [],
    add(option) {
      this.options.push(option);
    },
    replaceChildren(...options) {
      this.options = [...options];
      this.value = options[0]?.value || '';
    },
    classList: { toggle() {} },
  };
}

function fakeRoot() {
  const values = {
    operationType: 'add',
    operationThickness: '0.1',
    operationArea: 'full',
    layerName: 'Probe',
    targetLayer: '',
    etchTargetLayer: '',
    etchSurfaceMode: 'smooth',
    growthMode: 'direct',
    implantName: 'Implant 1',
    implantTilt: '0',
    electricalName: 'Electrical Region 1',
    electricalRegionType: 'p-inversion',
    electricalRegionSource: 'induced',
    roughFeatureSize: '1',
    roughAmplitude: '1',
    roughFeatureCv: '0',
    roughHeightCv: '0',
    roughPolarity: 'inverted',
    recordProcessType: 'anneal',
    recordProcessLabel: 'Anneal',
    recordTemperature: '',
    recordDuration: '',
    recordAmbient: '',
    recordNote: '',
  };
  const elements = new Map(
    Object.entries(values).map(([id, value]) => [id, fakeElement(id, value)]),
  );
  elements.get('recordProcessType').selectedOptions = [{ textContent: 'Anneal' }];
  return {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, fakeElement(id));
      return elements.get(id);
    },
    querySelectorAll() {
      return [];
    },
  };
}

function controllerForTask(
  taskResult,
  events,
  {
    mode = 'add',
    recorded = [],
    areaGeometry = () => [],
    initialModel = null,
    historicalEdit = false,
  } = {},
) {
  let model = initialModel || createModel();
  const maskState = {
    maskSourceMode: 'file',
    maskRoi: null,
    drawMask: { shapes: [] },
    maskTransform: { x: 0, y: 0, scale: 1, rotation: 0 },
    layout: { root: 'TOP', elements: [] },
    activeCell: 'TOP',
    selectedLayerKeys: ['7|0', '8|2'],
  };
  const root = fakeRoot();
  root.getElementById('operationType').value = mode;
  const controller = createProcessPanelController({
    root,
    getModel: () => model,
    setModel: (value) => {
      events.push('set-model');
      model = value;
    },
    getActiveFace: () => 'front',
    getMaskState: () => maskState,
    operationAreaGeometry: areaGeometry,
    selectedElement: () => true,
    manualMicron: (value) => Number(value),
    formatLengthField: (value) => String(value),
    processTaskController: {
      isBusy: () => false,
      run: async (...args) => {
        events.push('run-worker');
        return taskResult(model, ...args);
      },
    },
    saveHistory: () => events.push('save-history'),
    getHistoricalStepEdit: () =>
      historicalEdit === true ? { stepId: 'legacy-step' } : historicalEdit || null,
    beforeApply: async () => {
      events.push('prepare-variant');
      return { createVariant: true };
    },
    commitApplyBranch: async () => events.push('commit-variant'),
    recordProcessOperation: (operation) => {
      events.push('record-operation');
      recorded.push(operation);
    },
    clearBaseRevertSnapshot: () => {},
    colorNewLayer: () => {},
    colorNewImplant: () => {},
    colorNewElectricalRegion: () => events.push('color-electrical'),
    renderAll: () => events.push('render'),
    status: () => {},
  });
  controller.__root = root;
  controller.__getModel = () => model;
  controller.__getMaskState = () => maskState;
  return controller;
}

test('historical Apply does not commit a variant when the worker does not change the model', async () => {
  for (const taskResult of [
    () => ({ aborted: true }),
    () => ({ error: 'synthetic failure' }),
    () => ({ busy: true }),
    () => ({
      rejected: true,
      error: 'Process result rejected; synthetic invalid geometry.',
      result: { changed: true },
    }),
    () => ({ result: { changed: false, error: 'no change' } }),
  ]) {
    const events = [];
    const controller = controllerForTask(taskResult, events);
    await controller.applyOperation();
    assert.equal(events.includes('commit-variant'), false);
    assert.equal(events.includes('set-model'), false);
    assert.equal(events.includes('record-operation'), false);
  }
});

test('History edit preserves legacy rough and exposes modern Rough without two permanent UI entries', () => {
  const controller = controllerForTask(() => ({ result: { changed: false } }), []);
  for (const [morphology, mode] of [
    ['stochastic', 'rough-legacy'],
    ['stochastic-v2', 'rough'],
    ['pyramid', 'pyramid'],
  ]) {
    controller.loadOperationForEdit({
      kind: 'etch',
      replay: {
        version: 1,
        params: {
          type: 'etch',
          thickness: 0.75,
          face: 'front',
          surface: {
            kind: 'rough',
            morphology,
            featureSize: 0.3,
            meanHeight: 0.4,
            featureCv: 0.25,
            heightCv: 0.3,
            polarity: 'inverted',
            seed: 123,
          },
        },
      },
    });
    const surfaceSelect = controller.__root.getElementById('etchSurfaceMode');
    assert.equal(surfaceSelect.value, mode);
    assert.equal(
      surfaceSelect.options.find((option) => option.value === 'rough-legacy').disabled,
      morphology !== 'stochastic',
    );
    assert.equal(controller.__root.getElementById('roughSeed').value, '123');
  }
});

test('History editor preserves historical string surface tokens without implicit v2 upgrade', () => {
  const controller = controllerForTask(() => ({ result: { changed: false } }), []);
  for (const [surface, mode, legacy] of [
    ['smooth', 'smooth', false],
    ['', 'smooth', false],
    ['rough', 'rough-legacy', true],
    ['stochastic', 'rough-legacy', true],
    ['stochastic-v2', 'rough', false],
    ['pyramid', 'pyramid', false],
  ]) {
    assert.equal(
      controller.loadOperationForEdit({
        kind: 'etch',
        replay: {
          version: 1,
          params: { type: 'etch', thickness: 0.75, face: 'front', surface },
        },
      }),
      true,
    );
    const selector = controller.__root.getElementById('etchSurfaceMode');
    assert.equal(selector.value, mode, `history surface ${surface}`);
    assert.equal(
      selector.options.find((option) => option.value === 'rough-legacy').disabled,
      !legacy,
      `Legacy should only be enabled for historical v1 surface ${surface}`,
    );
  }
});

test('History edit does not silently upgrade morphology-less legacy Rough objects', () => {
  const controller = controllerForTask(() => ({ result: { changed: false } }), []);
  for (const surface of [
    { kind: 'rough', featureSize: 0.3, meanHeight: 0.4 },
    { kind: 'rough', morphology: 'rough', featureSize: 0.3, meanHeight: 0.4 },
  ]) {
    assert.equal(
      controller.loadOperationForEdit({
        kind: 'etch',
        replay: {
          version: 1,
          params: { type: 'etch', thickness: 0.75, face: 'front', surface },
        },
      }),
      true,
    );
    const selector = controller.__root.getElementById('etchSurfaceMode');
    assert.equal(selector.value, 'rough-legacy');
    assert.equal(
      selector.options.find((option) => option.value === 'rough-legacy').disabled,
      false,
    );
  }
});

test('Legacy option stays available through v2 selection until a History edit is saved', () => {
  const controller = controllerForTask(() => ({ result: { changed: false } }), [], {
    mode: 'etch',
    historicalEdit: true,
  });
  controller.loadOperationForEdit({
    kind: 'etch',
    replay: {
      version: 1,
      params: {
        type: 'etch',
        thickness: 0.75,
        face: 'front',
        surface: {
          kind: 'rough',
          morphology: 'stochastic',
          featureSize: 0.3,
          meanHeight: 0.4,
          featureCv: 0.25,
          heightCv: 0.3,
          seed: 123,
        },
      },
    },
  });
  const selector = controller.__root.getElementById('etchSurfaceMode');
  assert.equal(selector.value, 'rough-legacy');
  selector.value = 'rough';
  controller.updateUi();
  assert.equal(
    selector.options.find((option) => option.value === 'rough-legacy').disabled,
    false,
    'History edit must permit reverting to original v1 before save',
  );
});

test('Manual Rough writes v2, while an explicit Legacy history selection preserves v1', async () => {
  const morphologies = [];
  const controller = controllerForTask(
    (_model, _workerModel, params) => {
      morphologies.push(params.surface?.morphology);
      return { result: { changed: false } };
    },
    [],
    { mode: 'etch' },
  );
  const root = controller.__root;
  root.getElementById('operationThickness').value = '1';
  root.getElementById('etchProfile').value = 'directional';
  root.getElementById('etchSurfaceMode').value = 'rough';
  root.getElementById('roughFeatureSize').value = '0.3';
  root.getElementById('roughAmplitude').value = '0.4';
  root.getElementById('roughFeatureCv').value = '25';
  root.getElementById('roughHeightCv').value = '30';
  root.getElementById('roughSeed').value = '123';
  await controller.applyOperation();
  await controller.applyOperation({
    canonicalSurface: { morphology: 'stochastic', featureSize: 0.3, meanHeight: 0.4 },
  });
  controller.allowLegacyRough(true);
  root.getElementById('etchSurfaceMode').value = 'rough-legacy';
  await controller.applyOperation();
  assert.deepEqual(morphologies, ['stochastic-v2', 'stochastic-v2', 'stochastic']);
});

test('historical Apply commits the variant only after a successful changed worker result', async () => {
  const events = [];
  const controller = controllerForTask(
    (model) => ({
      result: { changed: true },
      model: {
        ...model,
        revision: model.revision + 1,
        processRevision: model.processRevision + 1,
      },
    }),
    events,
  );

  await controller.applyOperation();

  assert.ok(events.indexOf('run-worker') >= 0);
  assert.ok(events.indexOf('commit-variant') > events.indexOf('run-worker'));
  assert.ok(events.indexOf('set-model') > events.indexOf('commit-variant'));
  assert.ok(events.indexOf('record-operation') > events.indexOf('set-model'));
});

test('changed worker result is validated before Variant, model, or History commit', async () => {
  const events = [];
  const controller = controllerForTask((model) => {
    const invalid = structuredClone(model);
    invalid.regions[0].stack[0].z1 = invalid.regions[0].stack[0].z0;
    invalid.revision += 1;
    invalid.processRevision += 1;
    return { result: { changed: true }, model: invalid };
  }, events);

  await controller.applyOperation();

  assert.ok(events.includes('run-worker'));
  assert.equal(events.includes('commit-variant'), false);
  assert.equal(events.includes('save-history'), false);
  assert.equal(events.includes('set-model'), false);
  assert.equal(events.includes('record-operation'), false);
});

test('replay rejects invalid worker geometry before mutating replay History', async () => {
  const events = [];
  const controller = controllerForTask((model) => {
    const invalid = structuredClone(model);
    invalid.regions[0].stack[0].z1 = invalid.regions[0].stack[0].z0;
    invalid.revision += 1;
    invalid.processRevision += 1;
    return { result: { changed: true, layerId: 'layer-invalid' }, model: invalid };
  }, events);

  const result = await controller.replayOperations([
    {
      operation: {
        kind: 'add',
        label: 'Invalid replay result',
        replay: {
          version: 1,
          params: {
            type: 'add',
            name: 'Invalid',
            targetLayerId: '',
            thickness: 0.2,
            face: 'front',
            growth: 'direct',
          },
          areaMode: 'full',
        },
      },
      state: {
        maskSourceMode: 'file',
        maskRoi: null,
        maskTransform: { x: 0, y: 0, scale: 1, rotation: 0 },
        selectedLayerKeys: [],
        activeCell: null,
        layout: { elements: [], hierarchy: {} },
      },
    },
  ]);

  assert.equal(result.ok, false);
  assert.equal(result.completed, 0);
  assert.match(result.error, /Process result rejected/);
  assert.equal(events.includes('save-history'), false);
  assert.equal(events.includes('set-model'), false);
  assert.equal(events.includes('record-operation'), false);
});

test('Record process step advances History without running geometry worker', async () => {
  const events = [],
    recorded = [],
    controller = controllerForTask(
      () => {
        throw new Error('record-only step must not run the geometry worker');
      },
      events,
      { mode: 'record', recorded },
    );
  controller.__root.getElementById('recordTemperature').value = '425';
  controller.__root.getElementById('recordDuration').value = '30';
  controller.__root.getElementById('recordAmbient').value = 'forming gas';
  controller.__root.getElementById('recordNote').value = 'contact anneal';

  await controller.applyOperation();

  assert.equal(events.includes('run-worker'), false);
  assert.ok(events.indexOf('commit-variant') > events.indexOf('prepare-variant'));
  assert.ok(events.indexOf('save-history') > events.indexOf('commit-variant'));
  assert.ok(events.indexOf('set-model') > events.indexOf('save-history'));
  assert.ok(events.indexOf('record-operation') > events.indexOf('set-model'));
  assert.equal(controller.__getModel().processRevision, 1);
  assert.equal(recorded.length, 1);
  assert.deepEqual(recorded[0], {
    kind: 'record',
    label: 'Anneal',
    processType: 'anneal',
    geometryChanged: false,
    temperatureC: 425,
    durationMin: 30,
    ambient: 'forming gas',
    note: 'contact anneal',
    replay: { version: 1, kind: 'record' },
  });
});

test('Electrical process mode sends typed annotation metadata through the worker path', async () => {
  const events = [],
    recorded = [],
    controller = controllerForTask(
      (model) => ({
        result: { changed: true, electricalRegionId: 'electrical-1' },
        model: {
          ...model,
          electricalRegions: [
            {
              id: 'electrical-1',
              name: 'Electrical Region 1',
              color: '#7A6FD0',
              face: 'front',
              thickness: 0.1,
              regionType: 'p-inversion',
              source: 'induced',
              visible: true,
              patches: [],
            },
          ],
          nextElectricalRegionId: 2,
          revision: model.revision + 1,
          processRevision: model.processRevision + 1,
        },
      }),
      events,
      { mode: 'electrical', recorded },
    );

  await controller.applyOperation();

  assert.ok(events.includes('run-worker'));
  assert.ok(events.includes('color-electrical'));
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].kind, 'electrical');
  assert.equal(recorded[0].electricalRegionType, 'p-inversion');
  assert.equal(recorded[0].electricalRegionSource, 'induced');
});

test('successful geometry Apply stores a deterministic replay request', async () => {
  const events = [],
    recorded = [],
    controller = controllerForTask(
      (model) => ({
        result: { changed: true, layerId: 'layer-1' },
        model: {
          ...model,
          revision: model.revision + 1,
          processRevision: model.processRevision + 1,
        },
      }),
      events,
      { mode: 'add', recorded },
    );

  controller.__root.getElementById('operationThickness').value = '0.25';
  controller.__root.getElementById('operationArea').value = 'full';
  controller.__root.getElementById('growthMode').value = 'conformal';

  await controller.applyOperation();

  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].replay.version, 1);
  assert.deepEqual(recorded[0].replay.params, {
    type: 'add',
    name: 'Probe',
    targetLayerId: '',
    thickness: 0.25,
    face: 'front',
    growth: 'conformal',
  });
  assert.equal(recorded[0].replay.areaMode, 'full');
  assert.deepEqual(recorded[0].maskContext, {
    sourceMode: 'file',
    cell: 'TOP',
    layerKeys: ['7|0', '8|2'],
    transform: { x: 0, y: 0, scale: 1, rotation: 0 },
    roi: null,
  });
  assert.deepEqual(recorded[0].replay.maskContext, recorded[0].maskContext);
  assert.equal('areaRequest' in recorded[0].replay, false);
});

test('Continuous Etch UI commits exact circular/elliptical parameters into History and replay', async () => {
  const events = [],
    recorded = [];
  const controller = controllerForTask(
    (model, _workerModel, params, _label, request) => {
      assert.equal(request.mode, 'full');
      const next = applyContinuousRelease(model, params, model.boundary);
      return { ...next, validated: true };
    },
    events,
    { mode: 'etch', recorded },
  );
  const root = controller.__root;
  root.getElementById('etchProfile').value = 'continuous';
  root.getElementById('continuousShape').value = 'elliptical';
  root.getElementById('continuousLateral').value = '4';
  root.getElementById('operationThickness').value = '3';
  controller.updateUi();
  assert.equal(root.getElementById('etchTargetLayer').options[0].textContent, 'Select material…');
  assert.equal(root.getElementById('applyOperationBtn').disabled, true);
  root.getElementById('etchTargetLayer').value = 'base';
  controller.updateUi();
  assert.equal(root.getElementById('applyOperationBtn').disabled, false);
  await controller.applyOperation();
  assert.equal(controller.__getModel().kernel, 'vector-continuous-etch-v1');
  const owner = validateContinuousEtchModel(controller.__getModel());
  assert.equal(owner.operation.lateralUm, 4);
  assert.equal(owner.operation.verticalUm, 3);
  assert.equal(owner.operation.shape, 'elliptical');
  assert.deepEqual(events.slice(0, 5), [
    'prepare-variant',
    'run-worker',
    'commit-variant',
    'save-history',
    'set-model',
  ]);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].replay.params.continuousShape, 'elliptical');
  assert.equal(recorded[0].replay.params.continuousLateralUm, 4);
  root.getElementById('continuousShape').value = 'vertical';
  assert.equal(controller.loadOperationForEdit(recorded[0]), true);
  assert.equal(root.getElementById('continuousShape').value, 'elliptical');
  assert.equal(root.getElementById('continuousLateral').value, '4');
});

test('replayOperations re-runs saved geometry requests and preserves record-only Steps', async () => {
  const events = [],
    recorded = [],
    controller = controllerForTask(
      (model) => ({
        result: { changed: true, layerId: 'layer-replayed' },
        model: {
          ...model,
          revision: model.revision + 1,
          processRevision: model.processRevision + 1,
        },
      }),
      events,
      { mode: 'add', recorded },
    );

  const geometry = {
    operation: {
      kind: 'add',
      label: 'Deposit replayed layer',
      replay: {
        version: 1,
        params: {
          type: 'add',
          name: 'Replayed',
          targetLayerId: '',
          thickness: 0.2,
          face: 'front',
          growth: 'direct',
        },
        areaMode: 'full',
      },
    },
    state: {
      maskSourceMode: 'file',
      maskRoi: null,
      maskTransform: { x: 0, y: 0, scale: 1, rotation: 0 },
      selectedLayerKeys: [],
      activeCell: null,
      layout: { elements: [], hierarchy: {} },
    },
  };
  const recordOnly = {
    kind: 'record',
    label: 'Anneal',
    replay: { version: 1, kind: 'record' },
  };

  const result = await controller.replayOperations([geometry, recordOnly]);

  assert.deepEqual(result, { ok: true, completed: 2 });
  assert.equal(controller.__getModel().processRevision, 2);
  assert.deepEqual(
    recorded.map((operation) => operation.label),
    ['Deposit replayed layer', 'Anneal'],
  );
  assert.equal(events.filter((event) => event === 'save-history').length, 2);
  assert.equal(events.filter((event) => event === 'record-operation').length, 2);
});

test('record-only after exact Continuous Etch preserves analytic owner in manual and replay History', async () => {
  const baseline = createModel({ shape: 'rect', width: 20, height: 20, thickness: 10 });
  const released = attachContinuousEtchModel(baseline, {
    face: 'front',
    targetLayerIds: ['base'],
    shape: 'circular',
    lateralUm: 2,
    verticalUm: 2,
  });
  const original = structuredClone(released);
  const events = [],
    recorded = [];
  const controller = controllerForTask(
    () => {
      throw new Error('Record-only must not invoke the Process Worker');
    },
    events,
    { mode: 'record', recorded, initialModel: released },
  );
  const record = {
    kind: 'record',
    label: 'Final metadata',
    replay: { version: 1, kind: 'record' },
  };
  assert.deepEqual(await controller.replayOperations([record]), { ok: true, completed: 1 });
  assert.deepEqual(controller.__getModel(), original);
  assert.doesNotThrow(() => validateContinuousEtchModel(controller.__getModel()));
  controller.__root.getElementById('recordProcessLabel').value = 'M09';
  await controller.applyOperation();
  assert.deepEqual(controller.__getModel(), original);
  assert.doesNotThrow(() => validateContinuousEtchModel(controller.__getModel()));
  assert.equal(recorded.length, 2, 'Both History steps must be recorded without altering material');
  assert.equal(events.includes('run-worker'), false);
});

test('legacy downstream Step stops replay without guessing missing parameters', async () => {
  const events = [],
    controller = controllerForTask(() => {
      throw new Error('legacy operation must not reach worker');
    }, events);

  const result = await controller.replayOperations([{ kind: 'etch', label: 'Legacy etch' }]);

  assert.equal(result.ok, false);
  assert.equal(result.completed, 0);
  assert.match(result.error, /predates replay metadata/i);
  assert.equal(events.includes('run-worker'), false);
});

test('replay selected mask traverses the saved Cell hierarchy and pinned Layer context', async () => {
  const events = [],
    capturedAreas = [],
    controller = controllerForTask((model, _workerModel, _params, _label, areaRequest) => {
      capturedAreas.push(areaRequest);
      return {
        result: { changed: true, layerId: 'layer-root-replay' },
        model: {
          ...model,
          revision: model.revision + 1,
          processRevision: model.processRevision + 1,
        },
      };
    }, events);

  const maskContext = {
    sourceMode: 'file',
    cell: 'TOP',
    layerKeys: ['7|0'],
    transform: { x: 0, y: 0, scale: 1, rotation: 0 },
    roi: null,
  };
  const result = await controller.replayOperations([
    {
      operation: {
        kind: 'add',
        label: 'Deposit selected ITO',
        areaMode: 'mask',
        maskContext,
        replay: {
          version: 1,
          params: {
            type: 'add',
            name: 'ITO',
            targetLayerId: '',
            thickness: 0.075,
            face: 'front',
            growth: 'direct',
          },
          areaMode: 'mask',
          maskContext,
        },
      },
      state: {
        maskSourceMode: 'file',
        maskRoi: null,
        maskTransform: { x: 0, y: 0, scale: 1, rotation: 0 },
        selectedLayerKeys: ['99|0'],
        activeCell: null,
        layout: {
          root: 'TOP',
          hierarchy: {
            TOP: [{ name: 'CHILD', count: 1 }],
            CHILD: [],
          },
          elements: [
            {
              kind: 'polygon',
              layer: 7,
              datatype: 0,
              sourceCell: 'CHILD',
              points: [
                [0, 0],
                [10, 0],
                [10, 10],
                [0, 10],
              ],
            },
          ],
        },
      },
    },
  ]);

  assert.deepEqual(result, { ok: true, completed: 1 });
  assert.equal(capturedAreas.length, 1);
  assert.equal(capturedAreas[0].mode, 'mask');
  assert.equal(capturedAreas[0].elements.length, 1);
  assert.deepEqual(capturedAreas[0].maskTransform, maskContext.transform);
});

test('material menu refresh reuses exposure for unchanged model and Mask selection', () => {
  let calls = 0;
  const controller = controllerForTask(() => ({}), [], {
    mode: 'etch',
    areaGeometry: () => {
      calls++;
      return [];
    },
  });
  controller.updateUi();
  controller.updateUi();
  assert.equal(calls, 1);
  controller.__root.getElementById('operationArea').value = 'invert';
  controller.updateUi();
  assert.equal(calls, 2);
  controller.__getModel().revision++;
  controller.updateUi();
  assert.equal(calls, 3);
  controller.__getMaskState().selectedLayerKeys = ['9|0'];
  controller.updateUi();
  assert.equal(calls, 4);
  controller.__getMaskState().maskTransform.x = 1;
  controller.updateUi();
  assert.equal(calls, 5);
  controller.__getMaskState().maskRoi = { type: 'circle', r: 1, c: [0, 0] };
  controller.updateUi();
  assert.equal(calls, 6);
});

test('typed Recipe lengths reach the worker without manual grid rounding', async () => {
  let request;
  const controller = controllerForTask((model, workerModel, params) => {
    request = params;
    return { aborted: true };
  }, []);
  controller.__root.getElementById('operationThickness').value = '0.0004';
  await controller.applyOperation({ canonicalLengthUm: 0.00035 });
  assert.equal(request.thickness, 0.00035);
  assert.equal(controller.__getModel().processRevision, 0);
  request = null;
  await controller.applyOperation({ canonicalLengthUm: Infinity });
  assert.equal(request, null, 'invalid typed lengths must never start a worker');
});

test('Lift-off Step passes selected sacrificial layer into replay and History', async () => {
  const recorded = [];
  const events = [];
  let params;
  const controller = controllerForTask(
    (model, _current, candidate) => {
      params = candidate;
      return {
        result: { changed: true },
        model: {
          ...model,
          revision: model.revision + 1,
          processRevision: model.processRevision + 1,
        },
      };
    },
    events,
    { mode: 'liftoff', recorded },
  );
  const modelApi = await import('../model.js');
  const model = controller.__getModel();
  const resist = modelApi.applyOperation(model, {
    type: 'add',
    name: 'PMMA',
    thickness: 0.2,
    growth: 'direct',
    face: 'front',
    area: model.boundary,
  });
  controller.updateUi();
  controller.__root.getElementById('liftoffTargetLayer').value = resist.layerId;
  await controller.applyOperation();
  assert.equal(params.type, 'liftoff');
  assert.equal(params.sacrificialLayerId, resist.layerId);
  assert.equal(params.thickness, 0);
  assert.equal(recorded[0].kind, 'liftoff');
  assert.equal(recorded[0].replay.params.sacrificialLayerId, resist.layerId);
});

test('Lift-off selector lists sacrificial materials stored in array templates', async () => {
  const { ARRAY_MODEL_KERNEL } = await import('../model-array.js');
  const { rectMulti } = await import('../vector-geometry.js');
  const modelApi = await import('../model.js');
  const leaf = createModel({ shape: 'rect', width: 10, height: 10, thickness: 2 });
  const model = {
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
  const resist = modelApi.applyOperation(model, {
    type: 'add',
    name: 'PMMA',
    thickness: 0.2,
    area: rectMulti(10, 10, -5, 0),
    face: 'front',
  });
  const controller = controllerForTask(() => ({ result: { changed: false } }), [], {
    mode: 'liftoff',
    initialModel: model,
  });
  controller.updateUi();
  const select = controller.__root.getElementById('liftoffTargetLayer');
  assert.ok(select.options.some((option) => option.value === resist.layerId));
  assert.equal(select.disabled, false);
});

test('Lift-off requires an explicit sacrificial selection before Apply is enabled', async () => {
  const controller = controllerForTask(() => ({ result: { changed: false } }), [], {
    mode: 'liftoff',
  });
  const root = controller.__root;
  controller.updateUi();
  assert.equal(root.getElementById('applyOperationBtn').disabled, true);
  assert.equal(root.getElementById('liftoffTargetLayer').disabled, true);
  assert.match(root.getElementById('liftoffTargetHint').textContent, /Deposit and pattern/);

  const model = controller.__getModel();
  const modelApi = await import('../model.js');
  const resist = modelApi.applyOperation(model, {
    type: 'add',
    name: 'PMMA',
    thickness: 0.2,
    growth: 'direct',
    face: 'front',
    area: model.boundary,
  });
  controller.updateUi();
  assert.equal(root.getElementById('liftoffTargetLayer').disabled, false);
  assert.equal(root.getElementById('applyOperationBtn').disabled, true);
  root.getElementById('liftoffTargetLayer').value = resist.layerId;
  controller.updateUi();
  assert.equal(root.getElementById('applyOperationBtn').disabled, false);
  assert.match(root.getElementById('liftoffTargetHint').textContent, /supported deposits/);
});

test('Direct UI forwards fixed θ/φ through existing Worker and History contracts', async () => {
  const events = [],
    recorded = [];
  let applied;
  const controller = controllerForTask(
    (model, _source, params) => {
      applied = params;
      return {
        result: { changed: true, layerId: 'layer-1' },
        model: {
          ...model,
          revision: model.revision + 1,
          processRevision: model.processRevision + 1,
        },
      };
    },
    events,
    { recorded },
  );
  const root = controller.__root;
  root.getElementById('directTilt').value = '45';
  root.getElementById('directAzimuth').value = '-135';
  await controller.applyOperation();
  assert.deepEqual(applied.incidence, { tiltDeg: 45, azimuthDeg: -135 });
  assert.deepEqual(recorded[0].replay.params.incidence, { tiltDeg: 45, azimuthDeg: -135 });
});

test('invalid fixed Direct input is rejected before Worker and History', async () => {
  const events = [];
  const controller = controllerForTask(() => {
    throw Error('Worker should not start');
  }, events);
  controller.__root.getElementById('directTilt').value = '90';
  await controller.applyOperation();
  assert.equal(events.includes('run-worker'), false);
  assert.equal(events.includes('record-operation'), false);
});

test('Apply transports ROI-local File polygons without mutating the Mask', async () => {
  const requests = [];
  const controller = controllerForTask((_live, _model, _params, _label, request) => {
    requests.push(request);
    return { result: { changed: false } };
  }, []);
  const state = controller.__getMaskState();
  state.maskRoi = { type: 'square', c: [0, 0], size: 2, rotation: 0 };
  state.layout.elements = [
    {
      kind: 'polygon',
      layer: 7,
      points: [
        [10, 10],
        [11, 10],
        [10, 11],
      ],
    },
    {
      kind: 'polygon',
      layer: 7,
      points: [
        [0, 0],
        [1, 0],
        [0, 1],
      ],
    },
  ];
  controller.__root.getElementById('operationArea').value = 'invert';
  await controller.applyOperation();
  assert.equal(requests.at(-1).maskHasArea, true);
  assert.equal(requests.at(-1).elements.length, 1);
  assert.deepEqual(requests.at(-1).elements[0].points, state.layout.elements[1].points);
  assert.equal(state.layout.elements.length, 2);
  controller.__root.getElementById('operationArea').value = 'full';
  await controller.applyOperation();
  assert.deepEqual(requests.at(-1).elements, []);
});

test('Whole-face Array Apply skips unused Mask instance-index preparation', async () => {
  const { createRectangularGridArrayModel } = await import('../model-array-construction.js');
  const arrayModel = createRectangularGridArrayModel(
    createModel({ shape: 'rect', width: 1, height: 1, thickness: 2 }),
    { kind: 'rect-grid', rows: 2, columns: 2, pitchX: 1, pitchY: 1, activeSites: 4 },
  );
  let request;
  const controller = controllerForTask(
    (_live, _model, _params, _label, payload) => {
      request = payload;
      return { result: { changed: false } };
    },
    [],
    { initialModel: arrayModel },
  );
  const state = controller.__getMaskState();
  state.layout.elements = [
    {
      kind: 'polygon',
      layer: 7,
      datatype: 0,
      sourceCell: 'TOP',
      points: [
        [0, 0],
        [1, 0],
        [0, 1],
      ],
    },
  ];
  await controller.applyOperation();
  assert.equal(Object.hasOwn(request, 'maskIndex'), false);
  assert.deepEqual(request.elements, []);
});

test('Apply, edit and replay pin array repetition, file grid and explicit empty ROI to the step', async () => {
  for (const [source, options, expected] of [
    ['draw', { canonicalArrayRepeatDrawMask: true }, { arrayRepeatDrawMask: true }],
    ['file', { canonicalProcessGridUm: 0.0001 }, { processGridUm: 0.0001 }],
    ['draw', {}, {}],
  ]) {
    const recorded = [],
      requests = [];
    const task = (model, _workerModel, _params, _label, request) => {
      requests.push(structuredClone(request));
      return {
        result: { changed: true, layerId: 'layer-1' },
        model: {
          ...model,
          revision: model.revision + 1,
          processRevision: model.processRevision + 1,
        },
      };
    };
    const controller = controllerForTask(task, [], { recorded });
    controller.__root.getElementById('operationArea').value = 'mask';
    const state = controller.__getMaskState();
    state.maskSourceMode = source;
    state.drawMask.shapes.push({ type: 'rect', a: [-1, -1], b: [1, 1] });
    state.layout.elements.push({
      sourceCell: 'TOP',
      kind: 'path',
      pathType: 2,
      layer: 7,
      datatype: 0,
      points: [
        [0, 0],
        [1, 1],
      ],
      width: 0.1,
    });
    await controller.applyOperation(options);
    const operation = structuredClone(recorded[0]);
    assert.deepEqual(operation.replay.maskContext, operation.maskContext);
    const editor = controllerForTask(task, [], {
      historicalEdit: { maskContext: operation.maskContext },
    });
    Object.assign(editor.__getMaskState(), structuredClone(state));
    editor.__root.getElementById('operationArea').value = 'mask';
    await editor.applyOperation();
    state.maskRoi = { type: 'circle', c: [100, 100], r: 1 };
    const result = await controller.replayOperations([{ operation, state }]);
    assert.deepEqual(result, { ok: true, completed: 1 });
    assert.equal(requests.length, 3);
    for (const request of requests) {
      assert.equal(request.arrayRepeatDrawMask, expected.arrayRepeatDrawMask);
      assert.equal(request.processGridUm, expected.processGridUm);
      assert.equal(request.maskRoi, null);
      if (source === 'file') assert.equal(request.elements[0].pathType, 2);
    }
    operation.replay.maskContext.processGridUm = 0.1;
    const rejected = await controller.replayOperations([{ operation, state }]);
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /process grid/);
    assert.equal(requests.length, 3);
  }
});
