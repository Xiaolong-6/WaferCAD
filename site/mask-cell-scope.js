// An occurrence of C under A must not match another occurrence of C under B.
// Old projects have only a source cell and keep the original descendant lookup.
export function maskElementInScope(element, cell, legacyDescendants) {
  if (!cell) return false;
  return Array.isArray(element.ancestors)
    ? element.sourceCell === cell || element.ancestors.includes(cell)
    : legacyDescendants.has(element.sourceCell);
}

export function maskExportCellSelected(element, cells, root) {
  if (cells.has(element.sourceCell || root || 'ROOT')) return true;
  return element.ancestors?.some((ancestor) => cells.has(ancestor)) ?? false;
}
