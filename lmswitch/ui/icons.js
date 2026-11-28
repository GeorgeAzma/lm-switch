// One icon grid: 24 px, round 2 px strokes. Filled shapes are marked with "F:".
const ICONS = {
  send: "M12 19V5M5.5 11.5 12 5l6.5 6.5",
  stop: "F:M7 7h10v10H7z",
  retry: "M20 12a8 8 0 1 1-2.34-5.66M20 4v4h-4",
  edit: "M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4",
  copy: "M9 9h10v10H9zM5 15V5h10",
  speak: "M4 10v4h4l5 4V6L8 10H4zM16.5 9a4 4 0 0 1 0 6M19 6.5a7.5 7.5 0 0 1 0 11",
  mic: "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21",
  attach: "M12 5v14M5 12h14",
  screen: "M3 5h18v12H3zM8 21h8M12 17v4",
  camera: "M3 8h4l2-3h6l2 3h4v11H3zM12 16.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z",
  voice: "M5 10v4M9 7v10M13 4v16M17 8v8M21 11v2",
  left: "M14.5 6 8.5 12l6 6",
  right: "M9.5 6l6 6-6 6",
  x: "M6 6l12 12M18 6 6 18",
  eject: "M12 5 5 14h14zM5 19h14",
  folder: "M3 6.5h6.5l2 2.5H21v10H3z",
  pause: "M9 6v12M15 6v12",
  flip: "M12 4v16M9 7 4 12l5 5zM15 7l5 5-5 5z",
  play: "M8 5.5v13L18.5 12z",
};
function icon(name) {
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("class", "icon");
  const d = ICONS[name], p = document.createElementNS(ns, "path");
  p.setAttribute("d", d.replace(/^F:/, ""));
  if (d.startsWith("F:")) p.setAttribute("class", "fill");
  svg.append(p);
  return svg;
}
