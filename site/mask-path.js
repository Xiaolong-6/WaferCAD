import { EPS, bufferPolyline, circleMulti, unionGeometries } from './vector-geometry.js';

// The GDSII PATH convention is flush (0), round (1) or extended square (2).
// Older WaferCAD projects have no cap metadata and retain their round buffer.
export function maskPathGeometry(points, width, pathType = 1) {
  const radius = width / 2;
  if (!(radius > EPS) || points.length < 2) return [];
  if (pathType === 1) return bufferPolyline(points, radius, 28, false);
  if (pathType !== 0 && pathType !== 2) throw Error('Unsupported Mask PATH type.');
  const vertices = points.filter(
    ([x, y], i) => !i || x !== points[i - 1][0] || y !== points[i - 1][1],
  );
  const parts = [];
  for (let i = 1; i < vertices.length; i++) {
    const [x0, y0] = vertices[i - 1],
      [x1, y1] = vertices[i];
    const length = Math.hypot(x1 - x0, y1 - y0);
    const dx = (radius * (x1 - x0)) / length,
      dy = (radius * (y1 - y0)) / length;
    const start = pathType === 2 && i === 1,
      end = pathType === 2 && i === vertices.length - 1;
    const ax = start ? x0 - dx : x0,
      ay = start ? y0 - dy : y0;
    const bx = end ? x1 + dx : x1,
      by = end ? y1 + dy : y1;
    const first = [ax - dy, ay + dx];
    parts.push([[[first, [bx - dy, by + dx], [bx + dy, by - dx], [ax + dy, ay - dx], first]]]);
    // Keep the existing rounded interior joins, independent of the two ends.
    if (i > 1) parts.push(circleMulti(width, width, 28, x0, y0));
  }
  return unionGeometries(parts);
}
