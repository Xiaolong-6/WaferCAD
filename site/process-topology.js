import { prepareBoundaryIndex, boundaryChains } from './process-boundary-index.js';
import {
  bufferPolyline,
  cloneGeom,
  difference,
  intersection,
  isEmpty,
  lineIntervalsInMulti,
  multiBounds,
  pointInMulti,
  unionGeometries,
} from './vector-geometry.js';
import {
  LINE_INTERVAL_EPSILON,
  canonicalLineInterval,
  lineIntervalKey,
  partitionLineIntervals,
  pointAtLineT,
} from './line-intervals.js';

export const TOPOLOGY_EPSILON_UM = 1e-9;
export const INTERFACE_EPSILON_UM = 1e-8;
export const DEFAULT_COVERAGE_CRACK_TOLERANCE_UM = 1e-4;

export function stackSurfaceSegment(stack, face = 'front') {
  if (!stack?.length) return null;
  return face === 'front' ? stack.at(-1) : stack[0];
}

export function stackSurfaceZ(stack, face = 'front') {
  const segment = stackSurfaceSegment(stack, face);
  return segment ? (face === 'front' ? segment.z1 : segment.z0) : null;
}

export function stackSurfaceAppearance(segment, face = 'front') {
  return segment?.[face === 'back' ? 'backSurface' : 'frontSurface'] || null;
}

function cloneAppearance(appearance) {
  return appearance ? { ...appearance } : null;
}

function safeUnionParts(geometries, reuse = null) {
  const geoms = (geometries || []).filter((geom) => !isEmpty(geom));
  if (!geoms.length) return [];
  if (geoms.length === 1) return [cloneGeom(geoms[0])];
  try {
    const merged = unionGeometries(geoms, reuse);
    return isEmpty(merged) ? [] : [merged];
  } catch {
    const middle = Math.ceil(geoms.length / 2);
    return [
      ...safeUnionParts(geoms.slice(0, middle), reuse),
      ...safeUnionParts(geoms.slice(middle), reuse),
    ];
  }
}

function safeUnionGeometry(geometries, reuse = null) {
  return safeUnionParts(geometries, reuse).flatMap((geom) => geom);
}

function clippedRegionGeometry(region, clip) {
  if (!clip) return region.geom;
  const geom = intersection(region.geom, clip);
  return isEmpty(geom) ? [] : geom;
}

// A region may contain disconnected vertical material islands separated by
// real voids. Conformal sidewall geometry can only follow the SOLID connected
// to its exposed surface, not the full enclosing stack from bottom to top.
function exposedConnectedSolidLimit(stack, face) {
  if (!stack?.length) return null;
  if (face === 'front') {
    let limit = stack.at(-1).z0;
    for (let i = stack.length - 2; i >= 0; i--) {
      if (stack[i].z1 < limit - TOPOLOGY_EPSILON_UM) break;
      limit = Math.min(limit, stack[i].z0);
    }
    return limit;
  }
  let limit = stack[0].z1;
  for (let i = 1; i < stack.length; i++) {
    if (stack[i].z0 > limit + TOPOLOGY_EPSILON_UM) break;
    limit = Math.max(limit, stack[i].z1);
  }
  return limit;
}

export function regionSurfaceFaces(model, { face = 'front', clip = null } = {}) {
  const out = [];
  for (const region of model?.regions || []) {
    const segment = stackSurfaceSegment(region.stack, face);
    if (!segment) continue;
    const geom = clippedRegionGeometry(region, clip);
    if (isEmpty(geom)) continue;
    out.push({
      kind: 'exposed-horizontal',
      regionId: region.id,
      layerId: segment.layerId,
      z: face === 'front' ? segment.z1 : segment.z0,
      oppositeZ: face === 'front' ? region.stack[0].z0 : region.stack.at(-1).z1,
      connectedZ: exposedConnectedSolidLimit(region.stack, face),
      face,
      geom,
      appearance: cloneAppearance(stackSurfaceAppearance(segment, face)),
      stack: region.stack,
    });
  }
  return out;
}

export function exposedSurfaceGroups(
  model,
  { face = 'front', clip = null, layerId = null, preserveOppositeZ = true } = {},
) {
  const groups = new Map();
  for (const patch of regionSurfaceFaces(model, { face, clip })) {
    if (layerId && patch.layerId !== layerId) continue;
    const key = JSON.stringify([
      patch.layerId,
      patch.z,
      preserveOppositeZ ? patch.oppositeZ : null,
      preserveOppositeZ ? patch.connectedZ : null,
      patch.appearance || null,
    ]);
    if (!groups.has(key)) {
      groups.set(key, {
        kind: 'exposed-horizontal',
        layerId: patch.layerId,
        z: patch.z,
        oppositeZ: patch.oppositeZ,
        connectedZ: patch.connectedZ,
        face,
        appearance: cloneAppearance(patch.appearance),
        geoms: [],
      });
    }
    groups.get(key).geoms.push(patch.geom);
  }

  const out = [];
  for (const group of groups.values()) {
    for (const geom of safeUnionParts(group.geoms)) {
      const { geoms, ...rest } = group;
      out.push({ ...rest, geom });
    }
  }
  return out.sort((a, b) => (face === 'front' ? b.z - a.z : a.z - b.z));
}

export function visibleSurfaceGroups(model, { face = 'front', clip = null } = {}) {
  const groups = new Map();
  for (const patch of regionSurfaceFaces(model, { face, clip })) {
    const key = JSON.stringify([patch.layerId, patch.z]);
    if (!groups.has(key)) {
      groups.set(key, {
        kind: 'exposed-horizontal',
        layerId: patch.layerId,
        z: patch.z,
        face,
        geoms: [],
      });
    }
    groups.get(key).geoms.push(patch.geom);
  }
  return [...groups.values()].flatMap(({ geoms, ...group }) =>
    safeUnionParts(geoms).map((geom) => ({ ...group, geom })),
  );
}

export function extrusionGroupsFromTopology(model, clip = null, reuse = null) {
  const groups = new Map();
  for (const region of model?.regions || []) {
    const geom = clippedRegionGeometry(region, clip);
    if (isEmpty(geom)) continue;
    for (const segment of region.stack || []) {
      const key = JSON.stringify([segment.layerId, segment.z0, segment.z1]);
      if (!groups.has(key)) groups.set(key, { ...segment, geoms: [] });
      groups.get(key).geoms.push(geom);
    }
  }
  return [...groups.values()].map(({ geoms, ...segment }) => ({
    ...segment,
    polys: safeUnionGeometry(geoms, reuse),
  }));
}

export function sectionColumnsFromTopology(model, a, b) {
  const columns = [];
  for (const region of model?.regions || []) {
    for (const [t0, t1] of lineIntervalsInMulti(a, b, region.geom)) {
      columns.push({
        t0,
        t1,
        stack: (region.stack || []).map((segment) => ({
          ...segment,
          frontSurface: segment.frontSurface ? { ...segment.frontSurface } : undefined,
          backSurface: segment.backSurface ? { ...segment.backSurface } : undefined,
        })),
      });
    }
  }
  return columns;
}

export function sectionSlicesFromTopology(model, a, b) {
  const slices = [];
  for (const column of sectionColumnsFromTopology(model, a, b)) {
    for (let index = 0; index < column.stack.length; index++) {
      const segment = column.stack[index],
        below = column.stack[index - 1] || null,
        above = column.stack[index + 1] || null;
      slices.push({
        ...segment,
        t0: column.t0,
        t1: column.t1,
        below: below ? { ...below } : null,
        above: above ? { ...above } : null,
      });
    }
  }
  return slices;
}

export function materialSolidsFromTopology(model, clip = null) {
  const reuse = { polygonIds: new WeakMap(), components: new Map(), nextId: 0 };
  const layers = new Map();
  for (const item of extrusionGroupsFromTopology(model, clip, reuse)) {
    if (!layers.has(item.layerId)) layers.set(item.layerId, []);
    layers.get(item.layerId).push(item);
  }
  // Extrusion unions have finished; these intermediate polygons are no longer
  // part of later slab union inputs. Release their cached results now.
  reuse.components.clear();

  return [...layers].map(([layerId, items]) => {
    const events = new Map();
    for (const item of items) {
      for (const [z, kind] of [
        [item.z0, 'start'],
        [item.z1, 'end'],
      ]) {
        if (!events.has(z)) events.set(z, { start: [], end: [] });
        events.get(z)[kind].push(item);
      }
    }

    const levels = [...events.keys()].sort((a, b) => a - b),
      slabs = [];
    if (items.every((item) => item.z0 === items[0].z0)) {
      // A common substrate plane and successively terminating slices (e.g.
      // adaptive isotropic release) can be swept from top to bottom using
      // unions of only the newly active bands. Union is associative even when
      // XY regions overlap; do not assume material disjointness or relax any
      // scientific tolerance. Every slab still receives its exact union.
      let polys = [];
      const sourceItems = new Set();
      for (let index = levels.length - 2; index >= 0; index--) {
        const upper = levels[index + 1],
          added = events.get(upper).end;
        if (added.length) {
          polys = safeUnionGeometry([polys, ...added.map((item) => item.polys)], reuse);
          for (const item of added) sourceItems.add(item);
        }
        slabs[index] = { z0: levels[index], z1: upper, polys, sourceItems: new Set(sourceItems) };
      }
    } else {
      const active = new Set();
      for (let index = 0; index < levels.length - 1; index++) {
        const z0 = levels[index],
          z1 = levels[index + 1],
          event = events.get(z0);
        for (const item of event.end) active.delete(item);
        for (const item of event.start) active.add(item);
        const polys = safeUnionGeometry(
          [...active].map((item) => item.polys),
          reuse,
        );
        slabs.push({ z0, z1, polys, sourceItems: new Set(active) });
      }
    }

    const caps = [];
    for (let index = 0; index < slabs.length; index++) {
      const slab = slabs[index];
      for (const [z, normal, neighbor] of [
        [slab.z0, -1, slabs[index - 1]],
        [slab.z1, 1, slabs[index + 1]],
      ]) {
        // When every contributing extrusion is still present in the neighbor,
        // its union must contain this entire slab. There is no exposed cap.
        // Uncertain relations retain the unmodified exact polygon difference.
        const fullyCovered =
          neighbor &&
          slab.sourceItems.size <= neighbor.sourceItems.size &&
          [...slab.sourceItems].every((item) => neighbor.sourceItems.has(item));
        const polys = fullyCovered ? [] : difference(slab.polys, neighbor?.polys || []);
        if (!isEmpty(polys)) caps.push({ z, normal, polys });
      }
    }

    // Every following layer has a separate input set. Keep the memo bounded
    // to this layer so large 3D projects do not pin all Boolean results.
    reuse.components.clear();
    return {
      layerId,
      slabs: slabs.filter((slab) => !isEmpty(slab.polys)).map(({ sourceItems, ...slab }) => slab),
      caps,
    };
  });
}

// A physical corner is a change of wall direction, not a polygon sampling
// vertex. Both solid borders and array-instance junctions use this one rule.
function isPhysicalWallTurn(first, second, thresholdCosine) {
  const denominator = Math.hypot(first[0], first[1]) * Math.hypot(second[0], second[1]);
  return (
    denominator > 0 &&
    (first[0] * second[0] + first[1] * second[1]) / denominator >= -thresholdCosine
  );
}

// Construct exterior creases from already-owned sidewalls. A change of
// template, region, or material layer must not by itself become a black edge.
// A genuine three-dimensional junction does remain even when the meeting
// exposed sidewalls belong to different layers or have different Z coverage.
export function exteriorVerticalBordersFromSidewalls(sidewalls = [], thresholdDegrees = 20) {
  const points = new Map(),
    threshold = Math.cos((thresholdDegrees * Math.PI) / 180);
  for (const wall of sidewalls) {
    for (const part of wall.parts || [wall]) {
      if (part.buried || !(part.z1 > part.z0 + TOPOLOGY_EPSILON_UM)) continue;
      const offsets = wall.instanceTranslations?.length ? wall.instanceTranslations : [[0, 0]];
      for (const [x, y] of offsets) {
        const p = [part.p[0] + x, part.p[1] + y],
          q = [part.q[0] + x, part.q[1] + y],
          dx = q[0] - p[0],
          dy = q[1] - p[1],
          length = Math.hypot(dx, dy);
        if (!(length > TOPOLOGY_EPSILON_UM)) continue;
        for (const [point, sign] of [
          [p, 1],
          [q, -1],
        ]) {
          const key = topologyVerticalPointKey(point);
          if (!points.has(key)) points.set(key, { point, rays: [] });
          points.get(key).rays.push({
            z0: part.z0,
            z1: part.z1,
            direction: [(sign * dx) / length, (sign * dy) / length],
          });
        }
      }
    }
  }
  const lines = [];
  for (const { point, rays } of points.values()) {
    const levels = [...new Set(rays.flatMap(({ z0, z1 }) => [z0, z1]).map(topologyZKey))]
      .map(Number)
      .sort((a, b) => a - b);
    for (let index = 1; index < levels.length; index++) {
      const z0 = levels[index - 1],
        z1 = levels[index],
        midpoint = (z0 + z1) / 2;
      if (!(z1 > z0 + TOPOLOGY_EPSILON_UM)) continue;
      const active = rays.filter(
        (ray) =>
          ray.z0 <= midpoint + TOPOLOGY_EPSILON_UM && ray.z1 >= midpoint - TOPOLOGY_EPSILON_UM,
      );
      // Coincident wall ownership fragments can contribute identical outgoing
      // rays at a straight partition. Deduplicate geometric directions before
      // classifying the corner; do not erase real Z-coverage discontinuities.
      const unique = [];
      for (const ray of active) {
        if (
          !unique.some(
            (other) =>
              Math.abs(other.direction[0] - ray.direction[0]) <= 1e-10 &&
              Math.abs(other.direction[1] - ray.direction[1]) <= 1e-10,
          )
        )
          unique.push(ray);
      }
      const crease =
        unique.length === 1 ||
        unique.some((first, i) =>
          unique
            .slice(i + 1)
            .some((second) => isPhysicalWallTurn(first.direction, second.direction, threshold)),
        );
      if (crease)
        lines.push([
          [point[0], point[1], z0],
          [point[0], point[1], z1],
        ]);
    }
  }
  return lines;
}

export function solidBordersFromTopology(
  { slabs, caps },
  thresholdDegrees = 20,
  verticalOnly = false,
) {
  const lines = [];
  if (!verticalOnly)
    for (const { z, polys } of caps || [])
      for (const poly of polys || [])
        for (const ring of poly || [])
          for (let index = 1; index < ring.length; index++)
            lines.push([
              [...ring[index - 1], z],
              [...ring[index], z],
            ]);

  const threshold = Math.cos((thresholdDegrees * Math.PI) / 180);
  for (const { z0, z1, polys } of slabs || [])
    for (const poly of polys || [])
      for (const closed of poly || []) {
        const count = closed.length - 1;
        for (let index = 0; index < count; index++) {
          const p = closed[index],
            before = closed[(index + count - 1) % count],
            after = closed[(index + 1) % count],
            vx = after[0] - p[0],
            vy = after[1] - p[1];
          if (isPhysicalWallTurn([before[0] - p[0], before[1] - p[1]], [vx, vy], threshold))
            lines.push([
              [...p, z0],
              [...p, z1],
            ]);
        }
      }
  return lines;
}

function topologyZKey(value) {
  return Number(value).toPrecision(15);
}

function roughSurfaceKey(layerId, z, face) {
  return `${layerId}\u0000${topologyZKey(z)}\u0000${face}`;
}

function appearanceMapFromTopology(model, clip) {
  const map = new Map();
  for (const patch of appearanceSurfaceGroupsFromTopology(model, clip)) {
    const key = roughSurfaceKey(patch.layerId, patch.z, patch.face);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(patch);
  }
  return map;
}

function splitOwnedCapByAppearance(item, cap, roughMap, solidIndex) {
  const face = cap.normal > 0 ? 'front' : 'back',
    patches = roughMap.get(roughSurfaceKey(item.layerId, cap.z, face)) || [],
    parts = [];
  let remaining = cap.polys;

  for (const patch of patches) {
    const roughPolys = intersection(remaining, patch.polys);
    if (!isEmpty(roughPolys)) {
      parts.push({
        layerId: item.layerId,
        solidIndex,
        type: 'cap',
        face,
        z: cap.z,
        normal: cap.normal,
        polys: roughPolys,
        appearance: patch.appearance,
        profileNormal: patch.profileNormal,
        buried: Boolean(patch.buried),
      });
    }
    remaining = difference(remaining, patch.polys);
    if (isEmpty(remaining)) break;
  }

  if (!isEmpty(remaining)) {
    parts.push({
      layerId: item.layerId,
      solidIndex,
      type: 'cap',
      face,
      z: cap.z,
      normal: cap.normal,
      polys: remaining,
      appearance: null,
      profileNormal: cap.normal,
      buried: false,
    });
  }
  return parts;
}

function surfaceOwnerRank(part, layerOrder) {
  return [
    part.appearance ? 0 : 1,
    part.normal > 0 ? 0 : 1,
    layerOrder.get(part.layerId) ?? Number.MAX_SAFE_INTEGER,
    String(part.layerId),
  ];
}

function compareSurfaceOwnerRank(a, b) {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    if (a[index] === b[index]) continue;
    return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

function ownsMaterialInterface(current, other, layerOrder) {
  return (
    compareSurfaceOwnerRank(
      surfaceOwnerRank(current, layerOrder),
      surfaceOwnerRank(other, layerOrder),
    ) <= 0
  );
}

// Immutable input geometries are reused across the caps of one derived plan.
// A per-call WeakMap avoids repeatedly scanning every vertex of those caps.
// A negative result is only accepted if *every* pair of component bounding
// boxes is separated by more than the same EPS used by polygon-clipping.
function provablyDisjointCapComponents(a, b, boundsCache) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length <= 1 && b.length <= 1) return false;
  if (!a.length || !b.length || a.length * b.length > 2048) return false;
  const componentBounds = (geom) => {
    if (boundsCache.has(geom)) return boundsCache.get(geom);
    const boxes = [];
    for (const polygon of geom) {
      if (!Array.isArray(polygon) || !polygon.length) return null;
      let minX = Infinity,
        minY = Infinity,
        maxX = -Infinity,
        maxY = -Infinity;
      for (const ring of polygon) {
        if (!Array.isArray(ring)) return null;
        for (const point of ring) {
          if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1]))
            return null;
          minX = Math.min(minX, point[0]);
          minY = Math.min(minY, point[1]);
          maxX = Math.max(maxX, point[0]);
          maxY = Math.max(maxY, point[1]);
        }
      }
      if (!Number.isFinite(minX)) return null;
      boxes.push({ minX, minY, maxX, maxY });
    }
    boundsCache.set(geom, boxes);
    return boxes;
  };
  const left = componentBounds(a),
    right = componentBounds(b);
  if (!left || !right) return false;
  for (const x of left) {
    for (const y of right) {
      if (
        x.maxX >= y.minX - 1e-8 &&
        y.maxX >= x.minX - 1e-8 &&
        x.maxY >= y.minY - 1e-8 &&
        y.maxY >= x.minY - 1e-8
      )
        return false;
    }
  }
  return true;
}

function ownHorizontalMaterialCaps(rawCaps, layerOrder) {
  const owned = [];
  const boundsCache = new WeakMap();
  for (let index = 0; index < rawCaps.length; index++) {
    const cap = rawCaps[index];
    let remaining = cap.polys;

    for (let otherIndex = 0; otherIndex < rawCaps.length; otherIndex++) {
      if (otherIndex === index) continue;
      const other = rawCaps[otherIndex];
      if (other.layerId === cap.layerId) continue;
      if (Math.abs(other.z - cap.z) > INTERFACE_EPSILON_UM) continue;
      if (other.normal !== -cap.normal) continue;

      if (provablyDisjointCapComponents(remaining, other.polys, boundsCache)) continue;
      const overlap = intersection(remaining, other.polys);
      if (isEmpty(overlap)) continue;
      if (ownsMaterialInterface(cap, other, layerOrder)) {
        owned.push({
          ...cap,
          polys: overlap,
          buried: true,
          ownership: 'interface',
          interfaceLayerId: other.layerId,
        });
      }
      remaining = difference(remaining, overlap);
      if (isEmpty(remaining)) break;
    }

    if (!isEmpty(remaining)) {
      owned.push({
        ...cap,
        polys: remaining,
        ownership: cap.buried ? 'interface' : 'exterior',
        interfaceLayerId: null,
      });
    }
  }
  return owned;
}

function normalizeBoundaryRing(closed, isHole) {
  const points = Array.isArray(closed) ? closed : [],
    isClosed =
      points.length > 1 && points[0][0] === points.at(-1)[0] && points[0][1] === points.at(-1)[1],
    ring = (isClosed ? points.slice(0, -1) : points.slice()).map(([x, y]) => [x, y]);
  if (ring.length < 2) return [];

  const signedArea = ring.reduce((sum, point, index) => {
    const next = ring[(index + 1) % ring.length];
    return sum + point[0] * next[1] - point[1] * next[0];
  }, 0);
  if (signedArea > 0 !== !isHole) ring.reverse();
  return ring;
}

function ownVerticalMaterialSidewalls(solids, layerOrder) {
  const groups = new Map();
  solids.forEach((item, solidIndex) => {
    for (const slab of item.slabs) {
      for (const poly of slab.polys) {
        for (let ringIndex = 0; ringIndex < poly.length; ringIndex++) {
          const ring = normalizeBoundaryRing(poly[ringIndex], ringIndex > 0);
          for (let index = 0; index < ring.length; index++) {
            const p = ring[index],
              q = ring[(index + 1) % ring.length],
              line = canonicalLineInterval(p, q);
            if (!line) continue;
            const part = {
                layerId: item.layerId,
                solidIndex,
                type: 'sidewall',
                p,
                q,
                z0: slab.z0,
                z1: slab.z1,
                line,
              },
              key = lineIntervalKey(line);
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(part);
          }
        }
      }
    }
  });

  const owned = [];
  for (const entries of groups.values()) {
    const reference = entries[0].line;
    // An edge with one owner needs no XY partition or Z-ownership sorting.
    // The general path below produces exactly this canonical exterior wall.
    if (entries.length === 1) {
      const owner = entries[0];
      if (
        reference.t1 > reference.t0 + LINE_INTERVAL_EPSILON &&
        owner.z1 > owner.z0 + TOPOLOGY_EPSILON_UM
      ) {
        const a = pointAtLineT(reference, reference.t0),
          b = pointAtLineT(reference, reference.t1),
          [p, q] = reference.forward ? [a, b] : [b, a];
        owned.push({
          ...owner,
          p,
          q,
          buried: false,
          ownership: 'exterior',
          interfaceLayerIds: [],
        });
      }
      continue;
    }
    for (const { t0, t1, covering: xyCovering } of partitionLineIntervals(entries)) {
      const zLevels = [...new Set(xyCovering.flatMap((entry) => [entry.z0, entry.z1]))].sort(
        (a, b) => a - b,
      );
      for (let zIndex = 0; zIndex < zLevels.length - 1; zIndex++) {
        const z0 = zLevels[zIndex],
          z1 = zLevels[zIndex + 1];
        if (!(z1 > z0 + TOPOLOGY_EPSILON_UM)) continue;
        const covering = xyCovering.filter(
          (entry) => entry.z0 <= z0 + TOPOLOGY_EPSILON_UM && entry.z1 >= z1 - TOPOLOGY_EPSILON_UM,
        );
        if (!covering.length) continue;

        covering.sort((a, b) => {
          const ai = layerOrder.get(a.layerId) ?? Number.MAX_SAFE_INTEGER,
            bi = layerOrder.get(b.layerId) ?? Number.MAX_SAFE_INTEGER;
          if (ai !== bi) return ai - bi;
          return String(a.layerId).localeCompare(String(b.layerId));
        });

        const owner = covering[0],
          interfaceLayerIds = [
            ...new Set(
              covering
                .slice(1)
                .map((entry) => entry.layerId)
                .filter((id) => id !== owner.layerId),
            ),
          ],
          a = pointAtLineT(reference, t0),
          b = pointAtLineT(reference, t1),
          [p, q] = owner.line.forward ? [a, b] : [b, a];

        owned.push({
          ...owner,
          p,
          q,
          z0,
          z1,
          buried: interfaceLayerIds.length > 0,
          ownership: interfaceLayerIds.length ? 'interface' : 'exterior',
          interfaceLayerIds,
        });
      }
    }
  }
  return owned;
}

function topologyPointKey3d(point) {
  return point.map((value) => Number(value).toPrecision(14)).join(',');
}

function topologyLineKey(a, b) {
  const pa = topologyPointKey3d(a),
    pb = topologyPointKey3d(b);
  return pa < pb ? `${pa}|${pb}` : `${pb}|${pa}`;
}

function topologyVerticalPointKey(point) {
  // The same circular/tiling junction can arrive as exact zero and as a
  // sub-femtometre residual after translation or polygon clipping. Without
  // snapping that numerical zero, each one-ray endpoint becomes a fabricated
  // full-height exterior crease. The tolerance is 100,000× below the 0.1 nm
  // persisted geometry quantum; this affects outline ownership keys only.
  const keyCoordinate = (value) => {
    const number = Number(value);
    return (Math.abs(number) < 1e-9 ? 0 : number).toPrecision(14);
  };
  return `${keyCoordinate(point[0])},${keyCoordinate(point[1])}`;
}

function ownedVerticalBorderLines(solids, sidewalls) {
  // A solid's outline also contains material-to-material junctions. Limit
  // strong dark edges to vertices belonging to actual exterior sidewalls.
  // Buried interfaces stay available as translucent *surfaces*, without
  // appearing as black internal wiring in transparent inspection mode.
  const exposed = new Map();
  for (const sidewall of sidewalls || []) {
    if (sidewall.buried || !(sidewall.z1 > sidewall.z0 + TOPOLOGY_EPSILON_UM)) continue;
    for (const point of [sidewall.p, sidewall.q]) {
      const key = topologyVerticalPointKey(point);
      if (!exposed.has(key)) exposed.set(key, []);
      exposed.get(key).push({
        layerId: sidewall.layerId,
        z0: sidewall.z0,
        z1: sidewall.z1,
      });
    }
  }
  const groups = new Map();
  for (const item of solids) {
    // Horizontal cap outlines are handled separately below; do not allocate
    // and immediately discard them during exterior vertical-edge ownership.
    for (const [a, b] of solidBordersFromTopology(item, 20, true)) {
      if (Math.abs(a[2] - b[2]) <= TOPOLOGY_EPSILON_UM) continue;
      const z0 = Math.min(a[2], b[2]),
        z1 = Math.max(a[2], b[2]),
        key = topologyVerticalPointKey(a);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({
        layerId: item.layerId,
        point: [a[0], a[1]],
        z0,
        z1,
      });
    }
  }

  const lines = [];
  for (const entries of groups.values()) {
    const pointKey = topologyVerticalPointKey(entries[0].point);
    const external = exposed.get(pointKey) || [];
    if (!external.length) continue;
    const levels = [
      ...new Set(
        [...entries, ...external].flatMap((entry) => [entry.z0, entry.z1]).map(topologyZKey),
      ),
    ]
      .map(Number)
      .sort((a, b) => a - b);
    for (let index = 0; index < levels.length - 1; index++) {
      const z0 = levels[index],
        z1 = levels[index + 1];
      if (!(z1 > z0 + TOPOLOGY_EPSILON_UM)) continue;
      const covering = entries.filter(
          (entry) => entry.z0 <= z0 + TOPOLOGY_EPSILON_UM && entry.z1 >= z1 - TOPOLOGY_EPSILON_UM,
        ),
        uniqueLayers = new Set(covering.map((entry) => entry.layerId));
      if (uniqueLayers.size !== 1 || !covering.length) continue;
      const layerId = covering[0].layerId;
      const midpoint = (z0 + z1) / 2;
      if (
        !external.some(
          (part) =>
            part.layerId === layerId &&
            part.z0 <= midpoint + TOPOLOGY_EPSILON_UM &&
            part.z1 >= midpoint - TOPOLOGY_EPSILON_UM,
        )
      )
        continue;
      const [x, y] = covering[0].point;
      lines.push([
        [x, y, z0],
        [x, y, z1],
      ]);
    }
  }
  return lines;
}

function ownedMaterialBorderLines(solids, caps, sidewalls) {
  const lines = ownedVerticalBorderLines(solids, sidewalls);
  for (const cap of caps) {
    if (cap.appearance || cap.buried) continue;
    for (const poly of cap.polys || [])
      for (const ring of poly || [])
        for (let index = 1; index < ring.length; index++)
          lines.push([
            [...ring[index - 1], cap.z],
            [...ring[index], cap.z],
          ]);
  }

  const unique = new Map();
  for (const line of lines) {
    const key = topologyLineKey(line[0], line[1]);
    if (!unique.has(key)) unique.set(key, line);
  }
  return [...unique.values()];
}

export function ownedMaterialSurfacesFromTopology(model, clip = null) {
  const layerOrder = new Map((model?.layers || []).map((layer, index) => [layer.id, index])),
    solids = materialSolidsFromTopology(model, clip),
    roughMap = appearanceMapFromTopology(model, clip),
    rawCaps = [];

  solids.forEach((item, solidIndex) => {
    for (const cap of item.caps) {
      rawCaps.push(...splitOwnedCapByAppearance(item, cap, roughMap, solidIndex));
    }
  });

  const caps = ownHorizontalMaterialCaps(rawCaps, layerOrder),
    sidewalls = ownVerticalMaterialSidewalls(solids, layerOrder),
    borderLines = ownedMaterialBorderLines(solids, caps, sidewalls);
  return { caps, sidewalls, borderLines };
}

export function exposedLayerIdsFromTopology(model, area = model?.boundary, face = 'front') {
  if (!model || isEmpty(area)) return [];
  return [
    ...new Set(regionSurfaceFaces(model, { face, clip: area }).map((patch) => patch.layerId)),
  ];
}

export function materialInterfaceGroups(model, { clip = null } = {}) {
  const groups = new Map();
  for (const region of model?.regions || []) {
    const geom = clippedRegionGeometry(region, clip);
    if (isEmpty(geom)) continue;
    const stack = region.stack || [];
    for (let index = 0; index < stack.length - 1; index++) {
      const lower = stack[index],
        upper = stack[index + 1];
      if (Math.abs(lower.z1 - upper.z0) > INTERFACE_EPSILON_UM) continue;
      const z = (lower.z1 + upper.z0) / 2,
        lowerAppearance = cloneAppearance(lower.frontSurface),
        upperAppearance = cloneAppearance(upper.backSurface),
        key = JSON.stringify([lower.layerId, upper.layerId, z, lowerAppearance, upperAppearance]);
      if (!groups.has(key)) {
        groups.set(key, {
          kind: 'material-interface',
          z,
          lowerLayerId: lower.layerId,
          upperLayerId: upper.layerId,
          lowerAppearance,
          upperAppearance,
          geoms: [],
        });
      }
      groups.get(key).geoms.push(geom);
    }
  }

  return [...groups.values()].flatMap(({ geoms, ...group }) =>
    safeUnionParts(geoms).map((geom) => ({ ...group, geom })),
  );
}

export function appearanceSurfaceGroupsFromTopology(model, clip = null) {
  const groups = new Map();
  const addAppearance = ({ layerId, z, face, profileNormal, appearance, geom, buried }) => {
    if (appearance?.kind !== 'rough' || isEmpty(geom)) return;
    const key = JSON.stringify([
      layerId,
      z,
      face,
      profileNormal,
      appearance.profileId,
      appearance.featureSize,
      appearance.meanHeight,
      appearance.featureCv,
      appearance.heightCv,
      appearance.seed,
      appearance.sampleOrigin || null,
      appearance.geometryMode,
      appearance.morphology,
      appearance.polarity,
      appearance.etchDepth,
      buried,
    ]);
    if (!groups.has(key)) {
      groups.set(key, {
        kind: buried ? 'buried-appearance-interface' : 'exposed-appearance',
        layerId,
        z,
        face,
        profileNormal,
        appearance: cloneAppearance(appearance),
        buried,
        geoms: [],
      });
    }
    groups.get(key).geoms.push(geom);
  };

  for (const region of model?.regions || []) {
    const geom = clippedRegionGeometry(region, clip);
    if (isEmpty(geom)) continue;
    const stack = region.stack || [];

    for (let index = 0; index < stack.length; index++) {
      const segment = stack[index],
        below = stack[index - 1] || null,
        above = stack[index + 1] || null,
        frontBuried = Boolean(above && Math.abs(above.z0 - segment.z1) <= INTERFACE_EPSILON_UM),
        backBuried = Boolean(below && Math.abs(below.z1 - segment.z0) <= INTERFACE_EPSILON_UM),
        frontAppearance =
          segment.frontSurface?.kind === 'rough'
            ? segment.frontSurface
            : above?.backSurface?.kind === 'rough'
              ? above.backSurface
              : null,
        backAppearance =
          segment.backSurface?.kind === 'rough'
            ? segment.backSurface
            : below?.frontSurface?.kind === 'rough'
              ? below.frontSurface
              : null;

      addAppearance({
        layerId: segment.layerId,
        z: segment.z1,
        face: 'front',
        profileNormal: segment.frontSurface?.kind === 'rough' ? 1 : -1,
        appearance: frontAppearance,
        geom,
        buried: frontBuried,
      });
      addAppearance({
        layerId: segment.layerId,
        z: segment.z0,
        face: 'back',
        profileNormal: segment.backSurface?.kind === 'rough' ? -1 : 1,
        appearance: backAppearance,
        geom,
        buried: backBuried,
      });
    }
  }

  return [...groups.values()].flatMap(({ geoms, ...group }) =>
    safeUnionParts(geoms).map((geom) => ({ ...group, polys: geom })),
  );
}

export function uncoveredDomain(model, clip = model?.boundary) {
  if (!model || isEmpty(clip)) return [];
  let uncovered = cloneGeom(clip);
  try {
    const coveredParts = safeUnionParts(
      (model.regions || [])
        .map((region) => intersection(region.geom, clip))
        .filter((geom) => !isEmpty(geom)),
    );
    for (const covered of coveredParts) {
      if (isEmpty(uncovered)) break;
      uncovered = difference(uncovered, covered);
    }
    return uncovered;
  } catch (error) {
    throw new Error(
      `Coverage topology failed while deriving uncovered material: ${error?.message || String(error)}`,
    );
  }
}

function ringArea(ring) {
  let sum = 0;
  for (let index = 1; index < (ring || []).length; index++) {
    const a = ring[index - 1],
      b = ring[index];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

function geometryArea(geometry) {
  let total = 0;
  for (const polygon of geometry || []) {
    if (!polygon.length) continue;
    let value = Math.abs(ringArea(polygon[0]));
    for (let index = 1; index < polygon.length; index++) {
      value -= Math.abs(ringArea(polygon[index]));
    }
    total += Math.max(0, value);
  }
  return total;
}

export function classifyCoverageVoids(
  model,
  { clip = model?.boundary, crackTolerance = DEFAULT_COVERAGE_CRACK_TOLERANCE_UM } = {},
) {
  const all = uncoveredDomain(model, clip),
    cracks = [],
    voids = [];

  for (const polygon of all) {
    const geom = [polygon],
      bounds = multiBounds(geom),
      area = geometryArea(geom),
      narrow = Math.min(bounds.width, bounds.height) <= crackTolerance + TOPOLOGY_EPSILON_UM,
      tiny = area <= crackTolerance ** 2 * 4,
      item = {
        kind: narrow || tiny ? 'numerical-crack' : 'true-void',
        geom,
        bounds,
        area,
      };
    (narrow || tiny ? cracks : voids).push(item);
  }

  return { all, cracks, voids };
}

function packDisjointBands(bands, maxBatchSize = 8) {
  const batches = [];
  const overlaps = (a, b) =>
    !(
      a.maxX < b.minX - TOPOLOGY_EPSILON_UM ||
      b.maxX < a.minX - TOPOLOGY_EPSILON_UM ||
      a.maxY < b.minY - TOPOLOGY_EPSILON_UM ||
      b.maxY < a.minY - TOPOLOGY_EPSILON_UM
    );

  for (const band of bands || []) {
    if (isEmpty(band)) continue;
    const bounds = multiBounds(band);
    let batch = batches.find(
      (candidate) =>
        candidate.count < maxBatchSize &&
        candidate.bounds.every((otherBounds) => !overlaps(bounds, otherBounds)),
    );
    if (!batch) {
      batch = { geom: [], bounds: [], count: 0 };
      batches.push(batch);
    }
    batch.geom.push(...cloneGeom(band));
    batch.bounds.push(bounds);
    batch.count++;
  }
  return batches.map((batch) => batch.geom);
}

// A masked wall must be physically exposed inside this very opening. Clip
// the original edges before buffering: clipping the source polygon first
// would manufacture edges along the mask boundary.
function exposedEdgeChains(chains, window) {
  const out = [];
  for (const { points, closed } of chains) {
    const path = closed ? [...points, points[0]] : points;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1],
        b = path[i];
      const dx = b[0] - a[0],
        dy = b[1] - a[1];
      const length = Math.hypot(dx, dy);
      if (length <= TOPOLOGY_EPSILON_UM) continue;
      const at = (t) => [a[0] + dx * t, a[1] + dy * t];
      for (const [t0, t1] of lineIntervalsInMulti(a, b, window)) {
        // A mask edge coincident with the wall leaves one side covered.
        const [x, y] = at((t0 + t1) / 2);
        const offset = TOPOLOGY_EPSILON_UM / length;
        if (
          !pointInMulti([x - dy * offset, y + dx * offset], window) ||
          !pointInMulti([x + dy * offset, y - dx * offset], window)
        )
          continue;
        out.push({ points: [at(t0), at(t1)], closed: false });
      }
    }
  }
  return out;
}

export function conformalBoundaryBands(geom, amount, clip = null, { restrictEdges = false } = {}) {
  const distance = Math.max(0, Number(amount) || 0),
    bands = [];
  if (!(distance > TOPOLOGY_EPSILON_UM)) return bands;
  const index = prepareBoundaryIndex(geom);
  const chains = clip
    ? boundaryChains(index, multiBounds(clip), distance + 0.0002)
    : index.rings
        .filter(({ ring }) => ring.length >= 4)
        .map(({ ring }) => ({ points: ring.slice(0, -1), closed: true }));
  for (const { points, closed } of restrictEdges && clip
    ? exposedEdgeChains(chains, clip)
    : chains) {
    if (points.length < 2) continue;
    try {
      const band = bufferPolyline(points, distance, 32, closed);
      if (!isEmpty(band)) bands.push(band);
    } catch {
      // Preserve the existing local-edge fallback for pathological rings.
      const path = closed ? [...points, points[0]] : points;
      for (let i = 1; i < path.length; i++) {
        const band = bufferPolyline([path[i - 1], path[i]], distance, 20, false);
        if (!isEmpty(band)) bands.push(band);
      }
    }
  }
  return packDisjointBands(bands);
}

export function conformalMaterialWallTargets(model, band, { face = 'front', sourceZ } = {}) {
  const out = [];
  if (!model || isEmpty(band) || !Number.isFinite(sourceZ)) return out;

  for (const region of model.regions || []) {
    const localZ = stackSurfaceZ(region.stack, face),
      needsWall =
        localZ != null &&
        (face === 'front'
          ? localZ < sourceZ - TOPOLOGY_EPSILON_UM
          : localZ > sourceZ + TOPOLOGY_EPSILON_UM);
    if (!needsWall) continue;

    const geom = intersection(region.geom, band);
    if (isEmpty(geom)) continue;
    out.push({
      kind: 'material-wall',
      regionId: region.id,
      face,
      sourceZ,
      localZ,
      geom,
    });
  }
  return out;
}

export function conformalWallTargets(
  model,
  band,
  { face = 'front', source, voidDomain = [] } = {},
) {
  const sourceZ = Number(source?.z),
    materialWalls = conformalMaterialWallTargets(model, band, { face, sourceZ }).map((target) => ({
      ...target,
      z0: Math.min(target.localZ, target.sourceZ),
      z1: Math.max(target.localZ, target.sourceZ),
    })),
    voidWalls = [];

  if (
    !isEmpty(voidDomain) &&
    Number.isFinite(sourceZ) &&
    Number.isFinite(Number(source?.oppositeZ))
  ) {
    const geom = intersection(band, voidDomain),
      oppositeZ = Number(source.oppositeZ),
      z0 = Math.min(sourceZ, oppositeZ),
      z1 = Math.max(sourceZ, oppositeZ);
    if (!isEmpty(geom) && z1 > z0 + TOPOLOGY_EPSILON_UM) {
      voidWalls.push({
        kind: 'void-wall',
        face,
        sourceZ,
        oppositeZ,
        z0,
        z1,
        geom,
      });
    }
  }

  return { materialWalls, voidWalls };
}

export function deriveProcessTopology(model, { face = 'front', clip = null } = {}) {
  const domain = clip || model?.boundary || [];
  const coverage = classifyCoverageVoids(model, { clip: domain });
  return {
    kernel: 'surface-topology-v2',
    face,
    exposedFaces: visibleSurfaceGroups(model, { face, clip }),
    materialInterfaces: materialInterfaceGroups(model, { clip }),
    appearanceFaces: appearanceSurfaceGroupsFromTopology(model, clip),
    voids: coverage.voids,
    numericalCracks: coverage.cracks,
  };
}
