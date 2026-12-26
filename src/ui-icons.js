const SVG_NS = 'http://www.w3.org/2000/svg';

function makeSvgBase(size, strokeWidth = 1.8) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', String(strokeWidth));
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  return svg;
}

function appendNodes(svg, nodes) {
  for (const [tag, attrs] of nodes) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }
    svg.appendChild(el);
  }
  return svg;
}

const WIDGET_ICON_PATHS = {
  note: [
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
    ['polyline', { points: '14 2 14 8 20 8' }],
    ['line', { x1: '8', y1: '13', x2: '16', y2: '13' }],
    ['line', { x1: '8', y1: '17', x2: '13', y2: '17' }],
  ],
  checklist: [
    ['rect', { x: '3', y: '3', width: '18', height: '18', rx: '4' }],
    ['path', { d: 'm9 12 2 2 4-4' }],
  ],
  shelf: [
    ['path', { d: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z' }],
  ],
  webclip: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M3 12h18' }],
    ['path', { d: 'M12 3a14 14 0 0 1 0 18' }],
    ['path', { d: 'M12 3a14 14 0 0 0 0 18' }],
  ],
  pomodoro: [
    ['circle', { cx: '12', cy: '13', r: '8' }],
    ['path', { d: 'M12 9v4l2.5 1.5' }],
    ['path', { d: 'M9 2h6' }],
    ['path', { d: 'M12 2v3' }],
  ],
  monitor: [
    ['rect', { x: '3', y: '4', width: '18', height: '14', rx: '2' }],
    ['path', { d: 'M7 14v-3' }],
    ['path', { d: 'M12 14V8' }],
    ['path', { d: 'M17 14v-5' }],
    ['path', { d: 'M8 21h8' }],
  ],
  deadlines: [
    ['path', { d: 'M6 2h12' }],
    ['path', { d: 'M6 22h12' }],
    ['path', { d: 'M7 2v4l5 6-5 6v4' }],
    ['path', { d: 'M17 2v4l-5 6 5 6v4' }],
  ],
  'drop-studio': [
    ['path', { d: 'M5 12.55a11 11 0 0 1 14.08 0' }],
    ['path', { d: 'M8.53 16.11a6 6 0 0 1 6.95 0' }],
    ['path', { d: 'M12 3v7' }],
    ['path', { d: 'm9 7 3 3 3-3' }],
    ['circle', { cx: '12', cy: '20', r: '1', fill: 'currentColor' }],
  ],
  ai: [
    ['path', { d: 'M12 3l1.9 5.8a2 2 0 0 0 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 0-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 0-1.3-1.3L3 12l5.8-1.9a2 2 0 0 0 1.3-1.3Z' }],
  ],
};

const CHROME_ICON_PATHS = {
  rename: [
    ['path', { d: 'M12 20h9' }],
    ['path', { d: 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z' }],
  ],
  minimize: [
    ['line', { x1: '5', y1: '12', x2: '19', y2: '12' }],
  ],
  maximize: [
    ['rect', { x: '5', y: '5', width: '14', height: '14', rx: '2.5' }],
  ],
  restore: [
    ['rect', { x: '8', y: '4', width: '12', height: '12', rx: '2' }],
    ['path', { d: 'M4 10v8a2 2 0 0 0 2 2h8' }],
  ],
  close: [
    ['line', { x1: '18', y1: '6', x2: '6', y2: '18' }],
    ['line', { x1: '6', y1: '6', x2: '18', y2: '18' }],
  ],
  pin: [
    ['path', { d: 'M12 17v5' }],
    ['path', { d: 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z' }],
  ],
  reset: [
    ['path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' }],
    ['path', { d: 'M3 3v5h5' }],
  ],
};

export function createWidgetIconSvg(type, size = 15) {
  const nodes = WIDGET_ICON_PATHS[type] || WIDGET_ICON_PATHS.note;
  return appendNodes(makeSvgBase(size, 1.8), nodes);
}

export function createChromeIconSvg(kind, size = 13) {
  const nodes = CHROME_ICON_PATHS[kind] || CHROME_ICON_PATHS.close;
  return appendNodes(makeSvgBase(size, 1.8), nodes);
}
