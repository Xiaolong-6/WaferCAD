// The glTF POSITION accessor is Float32. Keep large wafer coordinates in a
// node's Float64 JSON transform and store vertices relative to that node.
// This is export-only: canonical Process coordinates remain unchanged.
export function glbCapLocalOrigin(cap) {
  const first = cap?.polys?.[0]?.[0]?.[0] || [0, 0];
  return [finite(first[0]), finite(first[1]), finite(cap?.z)];
}

export function glbSidewallLocalOrigin(parts) {
  const first = parts?.[0] || {};
  return [finite(first.p?.[0]), finite(first.p?.[1]), finite(first.z0)];
}

function finite(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

export function glbWorldAtFloat32Precision(value, axis, origin = null) {
  return origin ? origin[axis] + Math.fround(value - origin[axis]) : Math.fround(value);
}

export function glbLocalFloat32Positions(positions, origin = null) {
  if (!origin) return new Float32Array(positions);
  const result = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i++) result[i] = positions[i] - origin[i % 3];
  return result;
}

export function glbWorldBoundaryPositions(positions, origin = null) {
  if (!origin) return positions;
  const result = new Float64Array(positions.length);
  for (let i = 0; i < positions.length; i++) result[i] = positions[i] + origin[i % 3];
  return result;
}

// A shared node transform can still put a second island tens of millimetres
// from the first. Keep exact batches intact. Rebase independent islands when
// the rounding error exceeds half a 0.1 nm grid step. A 512 µm tile leaves
// room for local offsets while keeping ordinary layouts batched.
const MAX_ERROR_UM = 0.00005;
function losesPrecision(value, origin) {
  const offset = value - origin;
  return Math.abs(Math.fround(offset) - offset) > MAX_ERROR_UM;
}

function spatialGroups(items, anchor) {
  const groups = new Map();
  for (const item of items) {
    const key = anchor(item)
      .map((v) => Math.floor(v / 512))
      .join(',');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return [...groups.values()];
}

export function glbCapGroups(cap) {
  // A rough surface has one edge profile shared with its sidewalls. Keep
  // its topology and the numbering of those profiles under one owner.
  if (cap.appearance?.kind === 'rough' || !(cap.polys?.length > 1)) return [cap];
  const [x, y] = glbCapLocalOrigin(cap);
  const unsafe = cap.polys.some((poly) =>
    poly.some((ring) => ring.some(([u, v]) => losesPrecision(u, x) || losesPrecision(v, y))),
  );
  if (!unsafe) return [cap];
  // Retain every hole with its outer ring, along with layer, interface and
  // array instance metadata. No clipping or new material edges are introduced.
  return spatialGroups(cap.polys, (poly) => poly[0][0]).map((polys) => ({ ...cap, polys }));
}

export function glbSidewallGroups(parts) {
  if (parts.length < 2) return [parts];
  const [x, y, z] = glbSidewallLocalOrigin(parts);
  const unsafe = parts.some(
    ({ p, q, z0, z1 }) =>
      losesPrecision(p[0], x) ||
      losesPrecision(q[0], x) ||
      losesPrecision(p[1], y) ||
      losesPrecision(q[1], y) ||
      losesPrecision(z0, z) ||
      losesPrecision(z1, z),
  );
  return unsafe ? spatialGroups(parts, ({ p, z0 }) => [p[0], p[1], z0]) : [parts];
}
