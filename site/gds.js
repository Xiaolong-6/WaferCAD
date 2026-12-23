const MAX_FLATTENED_OBJECTS = 120000;

const REC = {
  UNITS: 0x03,
  ENDLIB: 0x04,
  BGNSTR: 0x05,
  STRNAME: 0x06,
  ENDSTR: 0x07,
  BOUNDARY: 0x08,
  PATH: 0x09,
  SREF: 0x0a,
  AREF: 0x0b,
  LAYER: 0x0d,
  DATATYPE: 0x0e,
  WIDTH: 0x0f,
  XY: 0x10,
  ENDEL: 0x11,
  SNAME: 0x12,
  COLROW: 0x13,
  STRANS: 0x1a,
  MAG: 0x1b,
  ANGLE: 0x1c,
  PATHTYPE: 0x21,
  BGNEXTN: 0x30,
  ENDEXTN: 0x31,
};

function i16(v, o) {
  return v.getInt16(o, false);
}
function i32(v, o) {
  return v.getInt32(o, false);
}
function ascii(bytes) {
  return new TextDecoder('ascii').decode(bytes).replace(/\0+$/, '').trim();
}
function real8(bytes) {
  if (!bytes.length || bytes.every((x) => x === 0)) return 0;
  const sign = bytes[0] & 0x80 ? -1 : 1,
    exp = (bytes[0] & 0x7f) - 64;
  let mant = 0,
    f = 1 / 256;
  for (let i = 1; i < 8; i++) {
    mant += bytes[i] * f;
    f /= 256;
  }
  return sign * mant * Math.pow(16, exp);
}
function affineIdentity() {
  return [1, 0, 0, 1, 0, 0];
}
function affineMul(p, q) {
  return [
    p[0] * q[0] + p[2] * q[1],
    p[1] * q[0] + p[3] * q[1],
    p[0] * q[2] + p[2] * q[3],
    p[1] * q[2] + p[3] * q[3],
    p[0] * q[4] + p[2] * q[5] + p[4],
    p[1] * q[4] + p[3] * q[5] + p[5],
  ];
}
function affinePoint(m, [x, y]) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}
function refMatrix(ref, offset = [0, 0]) {
  const a = ((ref.angle || 0) * Math.PI) / 180,
    s = ref.mag || 1,
    mirror = ref.reflect ? -1 : 1,
    c = Math.cos(a),
    sn = Math.sin(a);
  const local = [
    s * c,
    s * sn,
    -s * mirror * sn,
    s * mirror * c,
    (ref.xy?.[0] || 0) + offset[0],
    (ref.xy?.[1] || 0) + offset[1],
  ];
  return local;
}
function boundsOf(elements) {
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const e of elements) {
    for (const [x, y] of e.points || []) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  if (!Number.isFinite(minX)) return { minX: -1, minY: -1, maxX: 1, maxY: 1, width: 2, height: 2 };
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(maxX - minX, 1e-9),
    height: Math.max(maxY - minY, 1e-9),
  };
}

export function parseGDS(arrayBuffer) {
  const view = new DataView(arrayBuffer),
    u8 = new Uint8Array(arrayBuffer);
  let ended = false,
    inElement = false;
  let pos = 0,
    currentCell = null,
    currentElement = null;
  const cells = new Map(),
    cellOrder = [];
  let userUnitsPerDbu = null,
    metersPerDbu = null,
    dbuToMicron = 1,
    hasPhysicalUnits = false;
  while (pos + 4 <= view.byteLength) {
    const len = view.getUint16(pos, false);
    if (len < 4 || pos + len > view.byteLength)
      throw new Error(`Invalid GDS record at byte ${pos}.`);
    const type = u8[pos + 2],
      start = pos + 4,
      end = pos + len,
      data = u8.slice(start, end);
    if (type === REC.ENDLIB) {
      if (currentCell || inElement || len !== 4)
        throw Error('Invalid GDS ENDLIB before ENDSTR or ENDEL.');
      ended = true;
      break;
    }
    // Track even non-mask elements (TEXT, NODE, BOX) so EOF or a new
    // structure cannot implicitly close a partially received element.
    if ([REC.BOUNDARY, REC.PATH, REC.SREF, REC.AREF, 0x0c, 0x14, 0x15, 0x2d].includes(type)) {
      if (inElement || !currentCell)
        throw Error('Invalid GDS element outside a structure or missing ENDEL.');
      inElement = true;
    } else if (type === REC.ENDEL) {
      if (!inElement) throw Error('Unexpected GDS ENDEL.');
      inElement = false;
    } else if (type === REC.BGNSTR && currentCell) {
      throw Error('Missing GDS ENDSTR.');
    } else if (type === REC.ENDSTR && (inElement || !currentCell)) {
      throw Error('Invalid GDS ENDSTR or missing ENDEL.');
    }
    if (type === REC.UNITS && data.length >= 16) {
      userUnitsPerDbu = real8(data.slice(0, 8));
      metersPerDbu = real8(data.slice(8, 16));
      if (Number.isFinite(metersPerDbu) && metersPerDbu > 0) {
        dbuToMicron = metersPerDbu * 1e6;
        hasPhysicalUnits = true;
      }
    } else if (type === REC.BGNSTR) {
      currentCell = { name: '', elements: [] };
    } else if (type === REC.STRNAME && currentCell) {
      currentCell.name = ascii(data);
    } else if (type === REC.ENDSTR && currentCell) {
      if (currentCell.name) {
        cells.set(currentCell.name, currentCell);
        cellOrder.push(currentCell.name);
      }
      currentCell = null;
    } else if ([REC.BOUNDARY, REC.PATH, REC.SREF, REC.AREF].includes(type) && currentCell) {
      currentElement = {
        kind:
          type === REC.BOUNDARY
            ? 'polygon'
            : type === REC.PATH
              ? 'path'
              : type === REC.SREF
                ? 'sref'
                : 'aref',
        layer: 0,
        datatype: 0,
        width: 0,
        pathType: 0,
        points: [],
        name: '',
        mag: 1,
        angle: 0,
        reflect: false,
        cols: 1,
        rows: 1,
      };
    } else if (type === REC.LAYER && currentElement) {
      currentElement.layer = i16(view, start);
    } else if (type === REC.DATATYPE && currentElement) {
      currentElement.datatype = i16(view, start);
    } else if (type === REC.WIDTH && currentElement) {
      const signedWidth = i32(view, start);
      currentElement.width = Math.abs(signedWidth) * dbuToMicron;
      currentElement.absoluteWidth = signedWidth < 0;
    } else if (type === REC.PATHTYPE && currentElement?.kind === 'path') {
      currentElement.pathType = i16(view, start);
      if (![0, 1, 2, 4].includes(currentElement.pathType))
        throw Error('Unsupported GDS PATHTYPE ' + currentElement.pathType + '.');
    } else if ((type === REC.BGNEXTN || type === REC.ENDEXTN) && currentElement?.kind === 'path') {
      currentElement[type === REC.BGNEXTN ? 'beginExtension' : 'endExtension'] =
        i32(view, start) * dbuToMicron;
    } else if (type === REC.SNAME && currentElement) {
      currentElement.name = ascii(data);
    } else if (type === REC.STRANS && currentElement) {
      currentElement.reflect = (view.getUint16(start, false) & 0x8000) !== 0;
    } else if (type === REC.MAG && currentElement) {
      currentElement.mag = real8(data);
    } else if (type === REC.ANGLE && currentElement) {
      currentElement.angle = real8(data);
    } else if (type === REC.COLROW && currentElement) {
      currentElement.cols = Math.max(1, i16(view, start));
      currentElement.rows = Math.max(1, i16(view, start + 2));
    } else if (type === REC.XY && currentElement) {
      currentElement.points = [];
      for (let o = start; o + 7 < end; o += 8)
        currentElement.points.push([i32(view, o) * dbuToMicron, i32(view, o + 4) * dbuToMicron]);
      if (currentElement.kind === 'sref' && currentElement.points.length)
        currentElement.xy = currentElement.points[0];
    } else if (type === REC.ENDEL && currentElement && currentCell) {
      if (currentElement.kind === 'polygon' && currentElement.points.length > 2) {
        const p = currentElement.points;
        if (p.length > 3 && p[0][0] === p.at(-1)[0] && p[0][1] === p.at(-1)[1]) p.pop();
      }
      currentCell.elements.push(currentElement);
      currentElement = null;
    }
    pos += len;
  }
  if (!ended) throw Error('Truncated GDS file: missing ENDLIB.');
  if (!cells.size) throw new Error('No structures were found in this GDS file.');
  const referenced = new Set();
  for (const c of cells.values())
    for (const e of c.elements) if (e.kind === 'sref' || e.kind === 'aref') referenced.add(e.name);
  const roots = cellOrder.filter((n) => !referenced.has(n));
  const root = roots.at(-1) || cellOrder.at(-1);
  return {
    cells,
    cellOrder,
    roots,
    root,
    units: {
      xy: hasPhysicalUnits ? 'µm' : 'DBU',
      userUnitsPerDbu,
      metersPerDbu,
      dbuToMicron,
      hasPhysicalUnits,
    },
  };
}

// Type 4 specifies explicit straight extensions. Resolve them in world
// coordinates so the flattened path can use normal flush caps everywhere.
function applyPathExtensions(points, begin, end) {
  if (!Number.isFinite(begin) || !Number.isFinite(end) || points.length < 2)
    throw Error('Missing PATH extension or endpoint.');
  const last = points.length - 1;
  function extended(point, neighbor, distance) {
    const dx = point[0] - neighbor[0],
      dy = point[1] - neighbor[1],
      length = Math.hypot(dx, dy);
    if (!length || length + distance <= 0)
      throw Error('Unsupported PATH extension beyond an adjacent vertex.');
    return [point[0] + (distance * dx) / length, point[1] + (distance * dy) / length];
  }
  if (
    last === 1 &&
    Math.hypot(points[0][0] - points[1][0], points[0][1] - points[1][1]) + begin + end <= 0
  )
    throw Error('PATH extensions collapse its centerline.');
  const firstPoint = extended(points[0], points[1], begin);
  points[last] = extended(points[last], points[last - 1], end);
  points[0] = firstPoint;
}

export function flattenGDS(parsed, rootName) {
  const out = [],
    linework = [],
    warnings = [];
  const warningSet = new Set();
  let visitedInstances = 0;

  function warn(message) {
    if (warningSet.has(message)) return;
    warningSet.add(message);
    warnings.push(message);
  }

  function consumeBudget(count = 1) {
    visitedInstances += count;
    if (visitedInstances > MAX_FLATTENED_OBJECTS) {
      throw new Error(
        'Layout expands beyond the safe flatten limit of ' + MAX_FLATTENED_OBJECTS + ' objects.',
      );
    }
  }

  function visit(name, matrix, stack = []) {
    if (stack.includes(name)) {
      throw new Error(`Recursive GDS/OASIS hierarchy detected at cell "${name}".`);
    }
    if (stack.length > 32) {
      throw new Error('Layout hierarchy exceeds the safe depth limit of 32 references.');
    }
    const cell = parsed.cells.get(name);
    if (!cell) {
      warn(`Referenced layout cell "${name}" is missing; that instance was skipped.`);
      return;
    }
    consumeBudget();
    for (const e of cell.elements) {
      if (e.kind === 'polygon') {
        if (e.points.length >= 3) {
          consumeBudget();
          out.push({
            kind: 'polygon',
            sourceCell: name,
            ancestors: stack,
            layer: e.layer,
            datatype: e.datatype,
            points: e.points.map((p) => affinePoint(matrix, p)),
          });
        }
      } else if (e.kind === 'path') {
        const pts = e.points.map((p) => affinePoint(matrix, p));
        const sx = Math.hypot(matrix[0], matrix[1]),
          sy = Math.hypot(matrix[2], matrix[3]),
          scale = (sx + sy) / 2,
          width = e.absoluteWidth ? e.width : e.width * scale;
        if (e.pathType === 4)
          applyPathExtensions(pts, e.beginExtension * scale, e.endExtension * scale);
        const target = width > 0 ? out : linework;
        consumeBudget();
        target.push({
          kind: 'path',
          sourceCell: name,
          ancestors: stack,
          ...(e.pathType == null ? {} : { pathType: e.pathType === 4 ? 0 : e.pathType }),
          ...(e.absoluteWidth ? { absoluteWidth: true } : {}),
          layer: e.layer,
          datatype: e.datatype,
          points: pts,
          width,
        });
      } else if (e.kind === 'sref') {
        visit(e.name, affineMul(matrix, refMatrix(e)), [...stack, name]);
      } else if (e.kind === 'aref') {
        const p = e.points;
        if (p.length < 3) continue;
        const cols = Math.max(1, e.cols),
          rows = Math.max(1, e.rows);
        const cv = [(p[1][0] - p[0][0]) / cols, (p[1][1] - p[0][1]) / cols],
          rv = [(p[2][0] - p[0][0]) / rows, (p[2][1] - p[0][1]) / rows];
        const instanceCount = rows * cols;
        if (
          !Number.isSafeInteger(instanceCount) ||
          visitedInstances + instanceCount > MAX_FLATTENED_OBJECTS
        ) {
          throw new Error(
            'Layout expands beyond the safe flatten limit of ' +
              MAX_FLATTENED_OBJECTS +
              ' objects.',
          );
        }
        for (let r = 0; r < rows; r++)
          for (let c = 0; c < cols; c++)
            visit(
              e.name,
              affineMul(
                matrix,
                refMatrix({ ...e, xy: p[0] }, [c * cv[0] + r * rv[0], c * cv[1] + r * rv[1]]),
              ),
              [...stack, name],
            );
      }
    }
  }
  visit(rootName, affineIdentity());
  const bounds = boundsOf([...out, ...linework]);
  const combos = new Map();
  for (const e of out) {
    const key = `${e.sourceCell}|${e.layer}|${e.datatype}`;
    if (!combos.has(key))
      combos.set(key, { key, cell: e.sourceCell, layer: e.layer, datatype: e.datatype, count: 0 });
    combos.get(key).count++;
  }
  return {
    root: rootName || '',
    elements: out,
    linework,
    bounds,
    combos: [...combos.values()].sort(
      (a, b) => a.cell.localeCompare(b.cell) || a.layer - b.layer || a.datatype - b.datatype,
    ),
    units: parsed.units || { xy: 'DBU', dbuToMicron: 1, hasPhysicalUnits: false },
    warnings,
  };
}

export function makeDemoLayout() {
  const elements = [
    {
      kind: 'polygon',
      sourceCell: 'TOP',
      layer: 1,
      datatype: 0,
      points: [
        [-38000, -20000],
        [-8000, -20000],
        [-8000, 20000],
        [-38000, 20000],
      ],
    },
    {
      kind: 'polygon',
      sourceCell: 'TOP',
      layer: 1,
      datatype: 0,
      points: [
        [8000, -20000],
        [38000, -20000],
        [38000, 20000],
        [8000, 20000],
      ],
    },
    {
      kind: 'polygon',
      sourceCell: 'CONTACTS',
      layer: 2,
      datatype: 0,
      points: [
        [-31000, -10000],
        [-20000, -10000],
        [-20000, 10000],
        [-31000, 10000],
      ],
    },
    {
      kind: 'polygon',
      sourceCell: 'CONTACTS',
      layer: 2,
      datatype: 0,
      points: [
        [20000, -10000],
        [31000, -10000],
        [31000, 10000],
        [20000, 10000],
      ],
    },
    {
      kind: 'polygon',
      sourceCell: 'WINDOW',
      layer: 5,
      datatype: 0,
      points: [
        [-10000, -7000],
        [10000, -7000],
        [10000, 7000],
        [-10000, 7000],
      ],
    },
    {
      kind: 'path',
      sourceCell: 'GUIDES',
      layer: 99,
      datatype: 0,
      points: [
        [-45000, 0],
        [45000, 0],
      ],
      width: 0,
    },
  ];
  const operable = elements.filter((e) => e.kind === 'polygon' || e.width > 0),
    linework = elements.filter((e) => e.kind === 'path' && !(e.width > 0)),
    bounds = boundsOf(elements);
  const combos = new Map();
  for (const e of operable) {
    const key = `${e.sourceCell}|${e.layer}|${e.datatype}`;
    if (!combos.has(key))
      combos.set(key, { key, cell: e.sourceCell, layer: e.layer, datatype: e.datatype, count: 0 });
    combos.get(key).count++;
  }
  return {
    name: 'Demo mask',
    root: 'TOP',
    roots: ['TOP'],
    elements: operable,
    linework,
    bounds,
    combos: [...combos.values()],
    units: { xy: 'µm', dbuToMicron: 1, hasPhysicalUnits: true },
  };
}
