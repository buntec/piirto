import type { BoardObject, Point, Rectangle, Stroke } from "./model";

export type Camera = Point & { scale: number };
export const home: Camera = { x: 0, y: 0, scale: 1 };

export function localPoint(svg: SVGSVGElement, event: { clientX: number; clientY: number }) {
  // Include the host's transforms and scroll offset before undoing our camera.
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(
    svg.getScreenCTM()?.inverse(),
  );
  return { x: point.x, y: point.y };
}

export function world(point: Point, camera: Camera) {
  return { x: (point.x - camera.x) / camera.scale, y: (point.y - camera.y) / camera.scale };
}

export function zoom(camera: Camera, anchor: Point, factor: number) {
  const scale = Math.min(4, Math.max(0.25, camera.scale * factor));
  const fixed = world(anchor, camera);
  return { x: anchor.x - fixed.x * scale, y: anchor.y - fixed.y * scale, scale };
}

export function move(object: Rectangle | Stroke, delta: Point) {
  const shift = (p: Point) => ({ x: p.x + delta.x, y: p.y + delta.y });
  return object.type === "rectangle"
    ? { field: "position" as const, value: shift(object.position) }
    : { field: "points" as const, value: object.points.map(shift) };
}

export function box(start: Point, end: Point) {
  const width = Math.abs(end.x - start.x);
  const height = Math.abs(end.y - start.y);
  return width < 48 || height < 32
    ? { position: { x: start.x - 80, y: start.y - 40 }, size: { width: 160, height: 80 } }
    : {
        position: { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y) },
        size: { width, height },
      };
}

export function rectangleAt(objects: BoardObject[], point: Point) {
  return objects.findLast(
    (o): o is Rectangle =>
      o.type === "rectangle" &&
      point.x >= o.position.x &&
      point.x <= o.position.x + o.size.width &&
      point.y >= o.position.y &&
      point.y <= o.position.y + o.size.height,
  );
}

export function center(r: Rectangle) {
  return { x: r.position.x + r.size.width / 2, y: r.position.y + r.size.height / 2 };
}

// Intersect the center line with the box boundary.
export function edge(r: Rectangle, toward: Point) {
  const c = center(r);
  const dx = toward.x - c.x,
    dy = toward.y - c.y;
  const ratio = 2 * Math.max(Math.abs(dx) / r.size.width, Math.abs(dy) / r.size.height);
  return ratio ? { x: c.x + dx / ratio, y: c.y + dy / ratio } : c;
}
