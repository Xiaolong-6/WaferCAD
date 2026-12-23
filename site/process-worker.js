const versionQuery = self.location.search || '';
self.importScripts(`./vendor/polygon-clipping.umd.js${versionQuery}`);

let modulesPromise = null;
let prewarmEpoch = 0;

function modules() {
  if (!modulesPromise) {
    const versioned = (path) => {
      const url = new URL(path, self.location.href);
      url.search = versionQuery;
      return url.href;
    };
    modulesPromise = Promise.all([
      import(versioned('./process-face-execution.js')),
      import(versioned('./model.js')),
      import(versioned('./vector-geometry.js')),
      import(versioned('./draw-mask-geometry.js')),
      import(versioned('./mask-roi-geometry.js')),
      import(versioned('./selection-geometry.js')),
      import(versioned('./advanced-process-operations.js')),
      import(versioned('./project-schema.js')),
      import(versioned('./model-array-process.js')),
      import(versioned('./model-array.js')),
      import(versioned('./mask-instance-index.js')),
      import(versioned('./process-boundary-index.js')),
    ]).then(
      ([
        processFacesApi,
        modelApi,
        vectorApi,
        drawApi,
        maskRoiApi,
        selectionApi,
        advancedApi,
        projectSchema,
        arrayProcess,
        arrayApi,
        maskIndexApi,
        boundaryIndexApi,
      ]) => ({
        processFacesApi,
        modelApi,
        vectorApi,
        drawApi,
        maskRoiApi,
        selectionApi,
        advancedApi,
        projectSchema,
        arrayProcess,
        arrayApi,
        maskIndexApi,
        boundaryIndexApi,
      }),
    );
  }
  return modulesPromise;
}

function processArea(
  model,
  request,
  modelApi,
  vectorApi,
  drawApi,
  maskRoiApi,
  selectionApi,
  arrayApi,
  maskIndexApi,
  details,
) {
  const mode = request?.mode || 'full';
  const fileArray = arrayApi.isArrayModel(model) && request?.maskSourceMode === 'file';
  const repeatedDraw =
    arrayApi.isArrayModel(model) &&
    request?.maskSourceMode === 'draw' &&
    request?.arrayRepeatDrawMask === true;
  // Ordinary masks share all selection, clipping and inversion logic with
  // the exposed-material menu. Array queries retain their deferred path.
  if (!fileArray && !repeatedDraw && mode !== 'full') {
    const state = {
      model,
      layout: { elements: request?.elements || [] },
      maskSourceMode: request?.maskSourceMode || 'file',
      maskTransform: request?.maskTransform || { scale: 1 },
      maskRoi: request?.maskRoi,
      maskHasArea: request?.maskHasArea,
      drawMask: request?.drawMask,
    };
    return selectionApi
      .createSelectionGeometry({
        getState: () => state,
        selectedElement: () => true,
        maskPoint: (p) => maskRoiApi.maskLocalToWorld(p, state.maskTransform),
      })
      .operationAreaGeometry(mode, details);
  }
  const roiTransform = request?.maskSourceMode === 'draw' ? {} : request?.maskTransform;
  const limiter = request?.maskRoi
    ? maskRoiApi.maskRoiWorldGeometry(request.maskRoi, roiTransform)
    : null;

  // Reuse the exact single-cell Draw Mask within each physical array
  // instance, avoiding both redundant geometry and File Mask re-rounding.
  if (repeatedDraw && mode !== 'full') {
    const templateGeometry = drawApi.drawMaskGeometry(request.drawMask);
    if (vectorApi.isEmpty(templateGeometry)) return [];
    const envelope = limiter
      ? vectorApi.intersection(model.boundary, limiter)
      : structuredClone(model.boundary);
    if (vectorApi.isEmpty(envelope)) return [];
    return maskIndexApi.attachArrayMaskQuery(envelope, {
      index: null,
      mode,
      boundary: model.boundary,
      limiter,
      templateGeometry,
    });
  }

  // Array + file Mask is resolved per cell through the spatial instance index.
  // Global union/difference of a 60k-polygon lens can stall the process worker
  // before its first Kernel operation.
  if (fileArray) {
    const index =
      mode === 'full'
        ? null
        : request.maskIndex ||
          maskIndexApi.compileMaskInstanceIndex(request.elements || [], request.maskTransform);
    return maskIndexApi.deferredArrayMaskArea(
      {
        boundary: model.boundary,
        index,
        mode,
        limiter,
        processGridUm: request.processGridUm ?? null,
      },
      vectorApi,
    );
  }

  const area = modelApi.fullFaceGeometry(model);
  return limiter ? vectorApi.intersection(area, limiter) : area;
}

self.onmessage = async (event) => {
  const { id, model, params, areaRequest } = event.data || {};
  if (!id) return;
  const currentEpoch = ++prewarmEpoch;
  try {
    const {
      processFacesApi,
      modelApi,
      vectorApi,
      drawApi,
      maskRoiApi,
      selectionApi,
      advancedApi,
      projectSchema,
      arrayProcess,
      arrayApi,
      maskIndexApi,
      boundaryIndexApi,
    } = await modules();
    self.postMessage({ id, type: 'progress', stage: 'Preparing process area…' });
    const details = {};
    const area = processArea(
      model,
      areaRequest,
      modelApi,
      vectorApi,
      drawApi,
      maskRoiApi,
      selectionApi,
      arrayApi,
      maskIndexApi,
      details,
    );
    if (vectorApi.isEmpty(area)) {
      self.postMessage({
        id,
        type: 'done',
        model,
        result: {
          changed: false,
          error: areaRequest?.maskRoi
            ? 'The selected process area does not overlap the Mask ROI.'
            : 'The selected process area is empty.',
        },
      });
      return;
    }

    self.postMessage({ id, type: 'progress', stage: 'Computing process geometry…' });
    if (params?.type === 'etch' && params.etchProfile === 'continuous') {
      // Keep exact physical material in its dedicated model and avoid
      // mutating the old 2.5D candidate through the generic Process path.
      const continuousUrl = new URL('./continuous-etch-process.js', self.location.href);
      continuousUrl.search = versionQuery;
      const { applyContinuousRelease } = await import(continuousUrl.href);
      const result = applyContinuousRelease(model, params, area);
      self.postMessage({ id, type: 'progress', stage: 'Validating exact continuous material…' });
      projectSchema.validateProcessModel(result.model);
      self.postMessage({ id, type: 'done', ...result, validated: true });
      return;
    }
    const apply = (candidate, localParams) =>
      advancedApi.applyAdvancedProcessOperation(
        candidate,
        localParams,
        localParams.area,
        modelApi,
        vectorApi,
      ) ?? modelApi.applyOperation(candidate, localParams);
    const { model: nextModel, result } = processFacesApi.applyProcessFaces(
      model,
      { ...params, area },
      (candidate, localParams) =>
        arrayApi.isArrayModel(candidate)
          ? arrayProcess.applyArrayOperation(candidate, localParams, apply)
          : apply(candidate, localParams),
    );
    if (result?.changed) {
      if (details.invertCoveredWholeFace) result.invertCoveredWholeFace = true;
      self.postMessage({ id, type: 'progress', stage: 'Validating process geometry…' });
      try {
        projectSchema.validateProcessModel(nextModel);
      } catch (error) {
        self.postMessage({
          id,
          type: 'done',
          rejected: true,
          error: `Process result rejected; the previous structure and History were preserved. ${error.message}`,
        });
        return;
      }
    }
    self.postMessage({ id, type: 'done', model: nextModel, result, validated: true });
    // The committed candidate is immutable here. Yield between regions so a
    // new foreground request cancels idle preparation before computing.
    if (result?.changed)
      setTimeout(() => {
        boundaryIndexApi
          .prewarmModelBoundaryIndexes(nextModel, () => currentEpoch === prewarmEpoch)
          .catch(() => {}); // Optional cache work never turns success into failure.
      }, 250);
  } catch (error) {
    self.postMessage({
      id,
      type: 'error',
      message: error?.message || String(error || 'Unknown process error'),
    });
  }
};
