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
  'image-converter': [
    ['rect', { x: '3', y: '3', width: '14', height: '14', rx: '2' }],
    ['circle', { cx: '7.5', cy: '7.5', r: '1.2' }],
    ['polyline', { points: '17 12 13 8 5 17' }],
    ['path', { d: 'M21 10v9a2 2 0 0 1-2 2h-9' }],
  ],
  'pdf-tools': [
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
    ['polyline', { points: '14 2 14 8 20 8' }],
    ['path', { d: 'M8 14h2.5a1.5 1.5 0 0 0 0-3H8v6' }],
    ['path', { d: 'M14 14h3' }],
  ],
  schedule: [
    ['rect', { x: '3', y: '4', width: '18', height: '18', rx: '2' }],
    ['line', { x1: '16', y1: '2', x2: '16', y2: '6' }],
    ['line', { x1: '8', y1: '2', x2: '8', y2: '6' }],
    ['line', { x1: '3', y1: '10', x2: '21', y2: '10' }],
    ['line', { x1: '8', y1: '14', x2: '8.01', y2: '14' }],
    ['line', { x1: '12', y1: '14', x2: '12.01', y2: '14' }],
    ['line', { x1: '16', y1: '14', x2: '16.01', y2: '14' }],
    ['line', { x1: '8', y1: '18', x2: '8.01', y2: '18' }],
    ['line', { x1: '12', y1: '18', x2: '12.01', y2: '18' }],
  ],
  habits: [
    ['path', { d: 'M12 22c4 0 7-2.8 7-6.5 0-2.7-1.7-4.8-3.2-6.5-.5 1.3-1.4 2.1-2.5 2.4.4-2.5-.6-5.6-3.3-7.4.1 2.6-1.2 4.6-2.7 6.3C5.8 11.9 5 13.6 5 15.5 5 19.2 8 22 12 22z' }],
  ],
  links: [
    ['path', { d: 'M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z' }],
  ],
  today: [
    ['circle', { cx: '12', cy: '12', r: '4' }],
    ['line', { x1: '12', y1: '2', x2: '12', y2: '4.5' }],
    ['line', { x1: '12', y1: '19.5', x2: '12', y2: '22' }],
    ['line', { x1: '4.93', y1: '4.93', x2: '6.7', y2: '6.7' }],
    ['line', { x1: '17.3', y1: '17.3', x2: '19.07', y2: '19.07' }],
    ['line', { x1: '2', y1: '12', x2: '4.5', y2: '12' }],
    ['line', { x1: '19.5', y1: '12', x2: '22', y2: '12' }],
    ['line', { x1: '4.93', y1: '19.07', x2: '6.7', y2: '17.3' }],
    ['line', { x1: '17.3', y1: '6.7', x2: '19.07', y2: '4.93' }],
  ],
  ai: [
    ['path', { d: 'M12 3l1.9 5.8a2 2 0 0 0 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 0-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 0-1.3-1.3L3 12l5.8-1.9a2 2 0 0 0 1.3-1.3Z' }],
  ],
  games: [
    ['rect', { x: '2', y: '6', width: '20', height: '12', rx: '4' }],
    ['line', { x1: '6', y1: '12', x2: '10', y2: '12' }],
    ['line', { x1: '8', y1: '10', x2: '8', y2: '14' }],
    ['circle', { cx: '15.5', cy: '11', r: '0.8', fill: 'currentColor' }],
    ['circle', { cx: '17.5', cy: '13', r: '0.8', fill: 'currentColor' }],
  ],
  apps: [
    ['rect', { x: '3', y: '3', width: '7', height: '7', rx: '1.8' }],
    ['rect', { x: '14', y: '3', width: '7', height: '7', rx: '1.8' }],
    ['rect', { x: '14', y: '14', width: '7', height: '7', rx: '1.8' }],
    ['rect', { x: '3', y: '14', width: '7', height: '7', rx: '1.8' }],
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
  bell: [
    ['path', { d: 'M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9' }],
    ['path', { d: 'M10.3 21a1.94 1.94 0 0 0 3.4 0' }],
  ],
  'bell-off': [
    ['path', { d: 'M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5' }],
    ['path', { d: 'M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7' }],
    ['path', { d: 'M10.3 21a1.94 1.94 0 0 0 3.4 0' }],
    ['line', { x1: '2', y1: '2', x2: '22', y2: '22' }],
  ],
  plus: [
    ['line', { x1: '12', y1: '5', x2: '12', y2: '19' }],
    ['line', { x1: '5', y1: '12', x2: '19', y2: '12' }],
  ],
  file: [
    ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }],
    ['polyline', { points: '14 2 14 8 20 8' }],
  ],
  folder: [
    ['path', { d: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z' }],
  ],
  link: [
    ['path', { d: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71' }],
    ['path', { d: 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71' }],
  ],
  globe: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M3 12h18' }],
    ['path', { d: 'M12 3a14 14 0 0 1 0 18' }],
    ['path', { d: 'M12 3a14 14 0 0 0 0 18' }],
  ],
  app: [
    ['rect', { x: '3', y: '3', width: '7', height: '7', rx: '1.5' }],
    ['rect', { x: '14', y: '3', width: '7', height: '7', rx: '1.5' }],
    ['rect', { x: '14', y: '14', width: '7', height: '7', rx: '1.5' }],
    ['rect', { x: '3', y: '14', width: '7', height: '7', rx: '1.5' }],
  ],
  code: [
    ['polyline', { points: '16 18 22 12 16 6' }],
    ['polyline', { points: '8 6 2 12 8 18' }],
  ],
  image: [
    ['rect', { x: '3', y: '3', width: '18', height: '18', rx: '2', ry: '2' }],
    ['circle', { cx: '8.5', cy: '8.5', r: '1.5' }],
    ['polyline', { points: '21 15 16 10 5 21' }],
  ],
  paperclip: [
    ['path', { d: 'm21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48' }],
  ],
  'chevron-left': [
    ['polyline', { points: '15 18 9 12 15 6' }],
  ],
  'chevron-right': [
    ['polyline', { points: '9 18 15 12 9 6' }],
  ],
  grip: [
    ['circle', { cx: '9', cy: '6', r: '1.1', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '15', cy: '6', r: '1.1', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '9', cy: '12', r: '1.1', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '15', cy: '12', r: '1.1', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '9', cy: '18', r: '1.1', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '15', cy: '18', r: '1.1', fill: 'currentColor', stroke: 'none' }],
  ],
  sliders: [
    ['line', { x1: '4', y1: '6', x2: '20', y2: '6' }],
    ['circle', { cx: '9', cy: '6', r: '2' }],
    ['line', { x1: '4', y1: '12', x2: '20', y2: '12' }],
    ['circle', { cx: '15', cy: '12', r: '2' }],
    ['line', { x1: '4', y1: '18', x2: '20', y2: '18' }],
    ['circle', { cx: '11', cy: '18', r: '2' }],
  ],
  upload: [
    ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
    ['polyline', { points: '17 8 12 3 7 8' }],
    ['line', { x1: '12', y1: '3', x2: '12', y2: '15' }],
  ],
  'arrow-up': [
    ['line', { x1: '12', y1: '19', x2: '12', y2: '5' }],
    ['polyline', { points: '6 11 12 5 18 11' }],
  ],
  'arrow-down': [
    ['line', { x1: '12', y1: '5', x2: '12', y2: '19' }],
    ['polyline', { points: '18 13 12 19 6 13' }],
  ],
  flame: [
    ['path', { d: 'M12 22c4 0 7-2.8 7-6.5 0-2.7-1.7-4.8-3.2-6.5-.5 1.3-1.4 2.1-2.5 2.4.4-2.5-.6-5.6-3.3-7.4.1 2.6-1.2 4.6-2.7 6.3C5.8 11.9 5 13.6 5 15.5 5 19.2 8 22 12 22z' }],
  ],
  star: [
    ['polygon', { points: '12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2' }],
  ],
  copy: [
    ['rect', { x: '9', y: '9', width: '13', height: '13', rx: '2', ry: '2' }],
    ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }],
  ],
  check: [
    ['polyline', { points: '20 6 9 17 4 12' }],
  ],
  search: [
    ['circle', { cx: '11', cy: '11', r: '7' }],
    ['line', { x1: '21', y1: '21', x2: '16.65', y2: '16.65' }],
  ],
  minus: [
    ['line', { x1: '5', y1: '12', x2: '19', y2: '12' }],
  ],
  snowflake: [
    ['line', { x1: '12', y1: '2', x2: '12', y2: '22' }],
    ['line', { x1: '2', y1: '12', x2: '22', y2: '12' }],
    ['line', { x1: '4.93', y1: '4.93', x2: '19.07', y2: '19.07' }],
    ['line', { x1: '19.07', y1: '4.93', x2: '4.93', y2: '19.07' }],
    ['polyline', { points: '9 5 12 8 15 5' }],
    ['polyline', { points: '9 19 12 16 15 19' }],
    ['polyline', { points: '5 9 8 12 5 15' }],
    ['polyline', { points: '19 9 16 12 19 15' }],
  ],
  archive: [
    ['rect', { x: '3', y: '4', width: '18', height: '4', rx: '1' }],
    ['path', { d: 'M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8' }],
    ['line', { x1: '10', y1: '13', x2: '14', y2: '13' }],
  ],
  shield: [
    ['path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }],
  ],
  play: [
    ['polygon', { points: '7 4 19 12 7 20 7 4' }],
  ],
  list: [
    ['line', { x1: '8', y1: '6', x2: '21', y2: '6' }],
    ['line', { x1: '8', y1: '12', x2: '21', y2: '12' }],
    ['line', { x1: '8', y1: '18', x2: '21', y2: '18' }],
    ['circle', { cx: '4', cy: '6', r: '1', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '4', cy: '12', r: '1', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '4', cy: '18', r: '1', fill: 'currentColor', stroke: 'none' }],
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
