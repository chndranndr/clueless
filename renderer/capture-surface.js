function bindSelectionSurface({ document, bridge, selection }) {
  if (!document || !bridge || !selection) throw new TypeError('Selection surface requires document, bridge, and selection');
  let start;
  const cancelSelection = () => {
    start = null;
    bridge.cancel();
  };
  document.addEventListener('mousedown', (event) => {
    if (event.button !== 0) {
      cancelSelection();
      return;
    }
    start = { x: event.clientX, y: event.clientY };
    selection.style.display = 'block';
  });
  document.addEventListener('mousemove', (event) => {
    if (!start) return;
    const x = Math.min(start.x, event.clientX);
    const y = Math.min(start.y, event.clientY);
    const width = Math.abs(event.clientX - start.x);
    const height = Math.abs(event.clientY - start.y);
    Object.assign(selection.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px` });
  });
  document.addEventListener('mouseup', (event) => {
    if (!start) return;
    const x = Math.min(start.x, event.clientX);
    const y = Math.min(start.y, event.clientY);
    const width = Math.abs(event.clientX - start.x);
    const height = Math.abs(event.clientY - start.y);
    start = null;
    if (width > 0 && height > 0) bridge.complete({ x, y, width, height }); else cancelSelection();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') cancelSelection();
  });
  document.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    cancelSelection();
  });
}

if (typeof window !== 'undefined' && window.cluelessSelection) {
  bindSelectionSurface({
    document,
    bridge: window.cluelessSelection,
    selection: document.getElementById('selection')
  });
}

if (typeof module !== 'undefined') module.exports = { bindSelectionSurface };
