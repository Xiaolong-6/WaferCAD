import assert from 'node:assert/strict';
import test from 'node:test';

import { createProjectController } from '../../controllers/project-controller.js';
import { createWorkspacePersistenceController } from '../../controllers/workspace-persistence-controller.js';

test('New Project does not clear workspace when Recovery checkpoint is unavailable', async () => {
  const controls = new Map();
  const root = {
    getElementById(id) {
      if (!controls.has(id)) controls.set(id, {});
      return controls.get(id);
    },
  };
  const statusMessages = [];
  let resetCount = 0;
  let clearCount = 0;
  const controller = createProjectController({
    root,
    confirmAction: async () => true,
    checkpointBeforeReplace: async () => false,
    resetProjectState: () => {
      resetCount += 1;
    },
    snapshotManager: {
      clear: () => {
        clearCount += 1;
      },
    },
    status: (message, kind) => statusMessages.push({ message, kind }),
  });

  controller.bind();
  await root.getElementById('newProjectBtn').onclick();

  assert.equal(resetCount, 0);
  assert.equal(clearCount, 0);
  assert.match(statusMessages.at(-1)?.message || '', /checkpoint was not created/i);
  assert.equal(statusMessages.at(-1)?.kind, 'error');
});

test('Read-only tab may reset volatile New Project without touching owner storage', async () => {
  const controls = new Map();
  const root = {
    getElementById(id) {
      if (!controls.has(id)) controls.set(id, {});
      return controls.get(id);
    },
  };
  let checkpointCount = 0;
  let resetCount = 0;
  let clearCount = 0;
  const controller = createProjectController({
    root,
    confirmAction: async () => true,
    allowVolatileNewProject: () => true,
    checkpointBeforeReplace: async () => {
      checkpointCount += 1;
      return false;
    },
    resetProjectState: () => {
      resetCount += 1;
    },
    snapshotManager: {
      clear: () => {
        clearCount += 1;
      },
    },
    resetRoughDraftControls: () => {},
    clearRoiDrawingMode: () => {},
    clearMaskRoiDrawingMode: () => {},
    syncBaseControls: () => {},
    renderAll: () => {},
    renderSnapshots: () => {},
    fit3d: () => {},
    status: () => {},
  });
  controller.bind();
  await root.getElementById('newProjectBtn').onclick();
  assert.equal(checkpointCount, 0);
  assert.equal(resetCount, 1);
  assert.equal(clearCount, 1);
});

function openSafetyHarness(checkpointBeforeReplace) {
  const operations = [];
  const controller = createProjectController({
    root: { getElementById: () => ({}) },
    checkpointBeforeReplace: async (...args) => {
      operations.push(['checkpoint', ...args]);
      return checkpointBeforeReplace(...args);
    },
    readProjectFileTask: async () => ({ name: 'Imported', snapshots: [] }),
    loadProjectSnapshot: () => {
      operations.push(['load']);
      // Stop after proving the ordering, without needing DOM/renderer setup.
      throw new Error('test stopped immediately after loading begins');
    },
    status: (message, kind) => operations.push(['status', message, kind]),
  });
  return { controller, operations };
}

test('in-workspace Project Open fails closed if checkpoint returns false', async () => {
  const { controller, operations } = openSafetyHarness(() => false);
  const opened = await controller.openProjectFile({ name: 'incoming.wafercad' });

  assert.equal(opened, false);
  assert.deepEqual(
    operations.map((event) => event[0]),
    ['checkpoint', 'status'],
  );
  assert.equal(operations[0][1], 'pre-open-project');
  assert.match(operations[1][1], /Recovery checkpoint was not created/);
});

test('in-workspace Project Open fails closed if checkpoint throws', async () => {
  const { controller, operations } = openSafetyHarness(() => {
    throw new Error('IndexedDB write failed');
  });
  assert.equal(await controller.openProjectFile({ name: 'incoming.wafercad' }), false);
  assert.deepEqual(
    operations.map((event) => event[0]),
    ['checkpoint', 'status'],
  );
  assert.match(operations[1][1], /IndexedDB write failed/);
});

test('Project Open proceeds only after checkpoint success', async () => {
  const { controller, operations } = openSafetyHarness(() => true);
  assert.equal(await controller.openProjectFile({ name: 'incoming.wafercad' }), false);
  assert.deepEqual(operations.slice(0, 2), [['checkpoint', 'pre-open-project'], ['load']]);
});

test('already-protected Welcome Project Open avoids a second, not-ready checkpoint', async () => {
  const { controller, operations } = openSafetyHarness(() => false);
  assert.equal(
    await controller.openProjectFile({ name: 'incoming.wafercad' }, { startupProtected: true }),
    false,
  );
  assert.deepEqual(
    operations.map((event) => event[0]),
    ['load', 'status'],
  );
});

test('Layout Open passes explicit startup context into the checked importer', async () => {
  const calls = [];
  const controller = createProjectController({
    root: { getElementById: () => ({}) },
    importLayoutBuffer: async (...args) => {
      calls.push(args);
      return { format: 'OASIS' };
    },
    status: () => {},
  });
  const file = {
    name: 'mask.oas',
    size: 8,
    arrayBuffer: async () => new ArrayBuffer(8),
  };
  assert.equal(await controller.openLayoutFile(file), true);
  assert.equal(await controller.openLayoutFile(file, { startupProtected: true }), true);
  assert.deepEqual(
    calls.map((args) => args[3]),
    [{ startupProtected: false }, { startupProtected: true }],
  );
});

test('Recovery checkpoint refuses live replacement after lease loss during async work', async () => {
  let owner = true;
  const statuses = [];
  const controller = createWorkspacePersistenceController({
    root: { getElementById: () => null },
    workspaceSession: { hasWriteLease: () => owner, tabId: 'original-tab' },
    snapshotManager: {},
    status: (message, kind) => statuses.push({ message, kind }),
    taskController: {
      // The Recovery worker/IndexedDB task may complete after another tab
      // has taken ownership. A successful task result is not enough.
      runTask: async () => {
        owner = false;
        return { ok: true };
      },
    },
  });
  // Initialization makes the controller ready. This test runs in Node,
  // where browser IndexedDB is unavailable; the startup restore fails safely.
  await controller.initializePersistedWorkspace();
  assert.equal(await controller.checkpointCurrent('pre-open-project'), false);
  assert.match(statuses.at(-1)?.message || '', /lost autosave ownership/i);
});

test('Recovery checkpoint still allows replacement when lease remains held', async () => {
  const controller = createWorkspacePersistenceController({
    root: { getElementById: () => null },
    workspaceSession: { hasWriteLease: () => true, tabId: 'original-tab' },
    snapshotManager: {},
    status: () => {},
    taskController: { runTask: async () => ({ ok: true }) },
  });
  await controller.initializePersistedWorkspace();
  assert.equal(await controller.checkpointCurrent('pre-open-project'), true);
});

// Exercise the actual metadata pruning and controller paths with deterministic
// scheduling. Chromium covers the IndexedDB transaction/worker boundary.
function workspaceDatabase(t) {
  const prior = globalThis.indexedDB;
  const stores = new Map([
    ['workspace', new Map()],
    ['workspace-metadata', new Map()],
  ]);
  const request = (result) => {
    const req = { result };
    queueMicrotask(() => req.onsuccess());
    return req;
  };
  const db = {
    close() {},
    transaction() {
      const tx = {
        objectStore(name) {
          const values = stores.get(name);
          return {
            get: (key) => request(structuredClone(values.get(key))),
            getAll: () => request(structuredClone([...values.values()])),
            put: (record) => values.set(record.key, structuredClone(record)),
            delete: (key) => values.delete(key),
          };
        },
      };
      setImmediate(() => tx.oncomplete?.());
      return tx;
    },
  };
  globalThis.indexedDB = { open: () => request(db) };
  t.after(() => {
    if (prior === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = prior;
  });
  return stores;
}

async function transactionFixture(t, options = {}) {
  const stores = workspaceDatabase(t);
  const io = await import('../../workspace-persistence.js');
  const { createModel } = await import('../../model.js');
  const { projectForBenchmark, loadGeometryKernel } =
    await import('../../../scripts/process-benchmarks.mjs');
  const { CURRENT_PROJECT_VERSION } = await import('../../project-schema.js');
  const { createWorkspaceSessionController } =
    await import('../../controllers/workspace-session-controller.js');
  await loadGeometryKernel();
  const project = (name) => ({
    ...projectForBenchmark({
      model: createModel({ shape: 'rect', width: 2, height: 2, thickness: 2 }),
      section: { a: [-1, 0], b: [1, 0] },
    }),
    version: CURRENT_PROJECT_VERSION,
    name,
  });
  const storage = new Map();
  const local = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key),
  };
  const writer = createWorkspaceSessionController({ storage: local, tabId: 'writer' });
  const other = createWorkspaceSessionController({ storage: local, tabId: 'other' });
  (options.detached ? other : writer).takeOver();
  const live = { state: project('A') };
  const save = async (name) => {
    await io.saveWorkspaceState(project(name));
    storage.set('wafercad.workspace.persisted.v1', JSON.stringify({ saveId: name }));
  };
  await save('A');
  const controls = {};
  const messages = [];
  const controller = createWorkspacePersistenceController({
    root: { getElementById: (id) => controls[id] || null, querySelector: () => null },
    channelFactory: () => null,
    storage: local,
    workspaceSession: writer,
    buildProjectSnapshot: () => live.state,
    loadProjectSnapshot: (project) => {
      live.state = project;
      options.onLoaded?.(project);
    },
    normalizedProjectName: () => live.state.name,
    getProjectName: () => live.state.name,
    setProjectName: (name) => {
      live.state.name = name;
    },
    syncProjectNameInput() {},
    status: (message, level) => messages.push({ message, level }),
    confirmAction: options.confirmAction || (async () => true),
    chooseAction: options.chooseAction || (async () => 'cancel'),
    snapshotManager: { importRecords() {} },
    syncBaseControls() {},
    syncTransformInputs() {},
    renderAll() {},
    renderSnapshots() {},
    fit3d() {},
    recoveryIO: {
      createCheckpoint: io.createWorkspaceRecoveryCheckpoint,
      loadPoint: io.loadWorkspaceRecoveryPoint,
      saveState: io.saveWorkspaceState,
      ...options.recoveryIO,
    },
  });
  await controller.initializePersistedWorkspace();
  for (const id of [
    'workspaceRecoverySelect',
    'workspaceRestoreBtn',
    'workspaceRecoveryClearBtn',
    'workspaceTakeOverBtn',
    'safeReloadBtn',
    'saveProjectBtn',
  ])
    controls[id] = {};
  controller.bind();
  delete controls.workspaceRestoreBtn; // Skip DOM-only rendering in the storage fixture.
  messages.length = 0;
  return { controller, live, writer, other, io, save, project, messages, controls, stores };
}

test('Recovery at capacity protects the selected oldest or middle point and the rollback copy', async (t) => {
  const { io, controller, live, controls, project, stores } = await transactionFixture(t);
  const keys = [];
  for (let i = 0; i < 8; i++) {
    const key = await io.createWorkspaceRecoveryCheckpoint(project('point-' + i));
    stores.get('workspace-metadata').get(key).updatedAt = new Date(i * 1000).toISOString();
    keys.push(key);
  }
  for (const index of [0, 4]) {
    controls.workspaceRecoverySelect.value = keys[index];
    await controller.restoreSelectedRecovery();
    assert.equal(live.state.name, 'point-' + index);
    assert.equal((await io.loadWorkspaceState()).name, 'point-' + index);
    assert.equal((await io.loadWorkspaceRecoveryPoint(keys[index])).name, 'point-' + index);
    const points = await io.listWorkspaceRecoveryPoints();
    assert.equal(points.length, 8);
    assert.ok(points.some((p) => p.reason === 'pre-restore'));
  }
});

test('Failed protective checkpoint leaves the chosen target and live workspace intact', async (t) => {
  const { io, controller, live, controls, project, messages } = await transactionFixture(t, {
    recoveryIO: {
      createCheckpoint: async () => {
        throw new Error('injected quota failure');
      },
    },
  });
  const key = await io.createWorkspaceRecoveryCheckpoint(project('B'));
  controls.workspaceRecoverySelect.value = key;
  await controller.restoreSelectedRecovery();
  assert.equal(live.state.name, 'A');
  assert.equal((await io.loadWorkspaceRecoveryPoint(key)).name, 'B');
  assert.equal((await io.loadWorkspaceState()).name, 'A');
  assert.match(messages.at(-1).message, /quota failure/);
});

test('Restore waits for its own commit when an old autosave is suspended', async (t) => {
  const started = Promise.withResolvers(),
    unblock = Promise.withResolvers(),
    loaded = Promise.withResolvers();
  let writes = 0;
  const { controller, controls, io, project, messages, writer } = await transactionFixture(t, {
    onLoaded: (p) => {
      if (p.name === 'B') loaded.resolve();
    },
    recoveryIO: {
      saveState: async (...args) => {
        if (++writes === 1) {
          started.resolve();
          await unblock.promise;
        }
        return io.saveWorkspaceState(...args);
      },
    },
  });
  controls.workspaceRecoverySelect.value = await io.createWorkspaceRecoveryCheckpoint(project('B'));
  controller.scheduleStructural();
  const old = controller.persistNow({ force: true });
  await started.promise;
  const restore = controller.restoreSelectedRecovery();
  await loaded.promise;
  unblock.resolve();
  await Promise.all([old, restore]);
  writer.relinquish();
  assert.match(messages.at(-1).message, /Restored local recovery checkpoint/);
  assert.equal(writes, 2);
  assert.equal(controller.isDirty(), false);
  assert.equal((await io.loadWorkspaceState()).name, 'B');
});

test('Takeover refuses a stale confirmation and retries against the actual displaced state', async (t) => {
  let attempt = 0;
  const { save, io, controls, writer, messages } = await transactionFixture(t, {
    detached: true,
    chooseAction: async () => {
      if (++attempt === 1) await save('C');
      return 'use-current';
    },
  });
  await save('B');
  await controls.workspaceTakeOverBtn.onclick();
  assert.equal(writer.hasWriteLease(), false);
  assert.equal((await io.loadWorkspaceState()).name, 'C');
  assert.equal(messages.at(-1).level, 'warning');
  await controls.workspaceTakeOverBtn.onclick();
  assert.equal(writer.hasWriteLease(), true);
  assert.equal((await io.loadWorkspaceState()).name, 'A');
  const [displaced] = await io.listWorkspaceRecoveryPoints();
  assert.equal((await io.loadWorkspaceRecoveryPoint(displaced.key)).name, 'C');
});

test('A failed Load latest saved never falls through to retaining the detached tab', async (t) => {
  const { save, io, live, controls, writer, messages } = await transactionFixture(t, {
    detached: true,
    chooseAction: async () => 'load-saved',
  });
  await save('B');
  const open = globalThis.indexedDB.open;
  globalThis.indexedDB.open = () => {
    throw new Error('injected read failure');
  };
  await controls.workspaceTakeOverBtn.onclick();
  globalThis.indexedDB.open = open;
  assert.equal(messages.at(-1).level, 'error');
  assert.equal(writer.hasWriteLease(), false);
  assert.equal(live.state.name, 'A');
  assert.equal((await io.loadWorkspaceState()).name, 'B');
  await controls.workspaceTakeOverBtn.onclick();
  assert.equal(live.state.name, 'B');
  assert.equal(writer.hasWriteLease(), true);
});

test('Clear Recovery rechecks writer ownership and the exact confirmed keys', async (t) => {
  let attempt = 0;
  const { other, io, project, controls, writer } = await transactionFixture(t, {
    confirmAction: async () => {
      if (++attempt === 1) other.takeOver();
      if (attempt === 2) await io.createWorkspaceRecoveryCheckpoint(project('new'));
      return true;
    },
  });
  await io.createWorkspaceRecoveryCheckpoint(project('first'));
  await controls.workspaceRecoveryClearBtn.onclick();
  assert.equal((await io.listWorkspaceRecoveryPoints()).length, 1);
  writer.takeOver();
  await controls.workspaceRecoveryClearBtn.onclick();
  assert.equal((await io.listWorkspaceRecoveryPoints()).length, 2);
  await controls.workspaceRecoveryClearBtn.onclick();
  assert.equal((await io.listWorkspaceRecoveryPoints()).length, 0);
  assert.equal((await io.loadWorkspaceState()).name, 'A');
});

test('Manual Save during an older autosave commits the edited model before acknowledging it', async (t) => {
  const started = Promise.withResolvers(),
    unblock = Promise.withResolvers();
  let writes = 0;
  const { controller, controls, io, live, messages, writer } = await transactionFixture(t, {
    recoveryIO: {
      saveState: async (...args) => {
        if (++writes === 1) {
          started.resolve();
          await unblock.promise;
        }
        return io.saveWorkspaceState(...args);
      },
    },
  });
  controller.scheduleStructural();
  const old = controller.persistNow({ force: true });
  await started.promise;
  live.state = structuredClone(live.state);
  live.state.model.revision++;
  live.state.model.layers[0].name = 'Edited material';
  controller.scheduleStructural();
  const save = controls.saveProjectBtn.onclick();
  unblock.resolve();
  await Promise.all([old, save]);
  writer.relinquish();
  assert.match(messages.at(-1).message, /Saved "A" locally/);
  assert.equal(writes, 2);
  assert.equal(controller.isDirty(), false);
  assert.deepEqual((await io.loadWorkspaceState()).model, live.state.model);
  const [checkpoint] = await io.listWorkspaceRecoveryPoints();
  assert.deepEqual((await io.loadWorkspaceRecoveryPoint(checkpoint.key)).model, live.state.model);
});
