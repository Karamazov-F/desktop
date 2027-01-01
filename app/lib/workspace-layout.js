function workspaceWindowSize(work) {
  const width = Math.min(1100, work.width), height = Math.min(780, work.height);
  return { width, height, minWidth: Math.min(740, width), minHeight: Math.min(560, height) };
}

function workspacePageBounds(width, height, { railCollapsed }) {
  const left = railCollapsed ? 72 : 208;
  const top = 32;
  return { x: left, y: top, width: Math.max(1, width - left), height: Math.max(1, height - top) };
}

module.exports = { workspaceWindowSize, workspacePageBounds };
