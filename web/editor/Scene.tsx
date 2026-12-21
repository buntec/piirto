import { memo, useId } from "react";
import { center, edge } from "./geometry";
import type { BoardObject, Point, Presence, Rectangle } from "./model";

const blue = "#295de8";
const slate = "#303c56";

function connector(from: Rectangle, to: Rectangle) {
  const a = edge(from, center(to)),
    b = edge(to, center(from));
  const top = from.position.y,
    end = to.position.y;
  if (
    Math.abs(center(from).x - center(to).x) <= (from.size.width + to.size.width) / 2 &&
    Math.abs(center(from).y - center(to).y) <= (from.size.height + to.size.height) / 2
  ) {
    // Route above touching or overlapping boxes so the arrow is still selectable.
    const y = Math.min(top, end) - 64;
    const x1 = center(from).x - from.size.width / 4,
      x2 = center(to).x + to.size.width / 4;
    return {
      path: `M${x1} ${top} C${x1 - 50} ${y} ${x2 + 50} ${y} ${x2} ${end}`,
      tag: { x: x1, y: top - 32 },
    };
  }
  return { path: `M${a.x} ${a.y} L${b.x} ${b.y}`, tag: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
}

export function ink(points: Point[]) {
  return points.map(({ x, y }) => `${x},${y}`).join(" ");
}

function Name({ names, at }: { names: string; at: Point }) {
  return (
    names && (
      <text
        x={at.x}
        y={at.y - 9}
        fill="#a4336e"
        stroke="#fff"
        strokeWidth={4}
        paintOrder="stroke"
        fontSize={14}
        fontWeight={650}
        pointerEvents="none"
      >
        {names}
      </text>
    )
  );
}

export const Scene = memo(function Scene({
  objects,
  selected,
  presence,
  link,
}: {
  objects: BoardObject[];
  selected?: string;
  presence: readonly Presence[];
  link?: { from: Rectangle; to: Point };
}) {
  const marker = useId();
  const boxes = new Map(objects.filter((o) => o.type === "rectangle").map((o) => [o.id, o]));
  function names(id: string) {
    return presence
      .filter((p) => p.selection.includes(id))
      .map((p) => p.actor.id)
      .join(", ");
  }
  return (
    <>
      <defs>
        <marker
          id={marker}
          orient="auto"
          refX="9"
          refY="5"
          markerWidth="10"
          markerHeight="10"
          markerUnits="userSpaceOnUse"
        >
          <path d="M0 0 L10 5 L0 10 Z" fill={slate} />
        </marker>
      </defs>
      {objects.map((o) => {
        if (o.type !== "arrow") return null;
        const from = boxes.get(o.endpoints.from),
          to = boxes.get(o.endpoints.to);
        if (!from || !to) return null;
        const line = connector(from, to);
        const remote = names(o.id);
        return (
          <g key={o.id} data-id={o.id} aria-label={`Arrow from ${from.label} to ${to.label}`}>
            <path
              d={line.path}
              fill="none"
              stroke="transparent"
              vectorEffect="non-scaling-stroke"
              strokeWidth={20}
            />
            <path
              d={line.path}
              fill="none"
              stroke={selected === o.id ? blue : remote ? "#a4336e" : slate}
              strokeWidth={selected === o.id ? 4 : 2}
              markerEnd={`url(#${marker})`}
            />
            <Name names={remote} at={line.tag} />
          </g>
        );
      })}
      {[...boxes.values()].map((r, index) => {
        const active = r.id === selected;
        const remote = names(r.id);
        const { width, height } = r.size;
        return (
          <g
            key={r.id}
            data-id={r.id}
            aria-label={r.label || "Unlabeled rectangle"}
            transform={`translate(${r.position.x} ${r.position.y})`}
          >
            <rect
              width={width}
              height={height}
              rx={10}
              fill={["#e1ecff", "#ffefb9", "#d5f4e9", "#f6e2fa"][index % 4]}
              stroke={active ? blue : slate}
              strokeWidth={active ? 3 : 1.75}
            />
            {remote && (
              <rect
                x={-5}
                y={-5}
                width={width + 10}
                height={height + 10}
                rx={13}
                fill="none"
                stroke="#a4336e"
                strokeWidth={2}
                strokeDasharray="6 4"
                pointerEvents="none"
              />
            )}
            <foreignObject width={width} height={height}>
              <div>{r.label}</div>
            </foreignObject>
            <Name names={remote} at={{ x: 0, y: -4 }} />
          </g>
        );
      })}
      {objects.map(
        (o) =>
          o.type === "stroke" && (
            <Ink
              key={o.id}
              id={o.id}
              points={o.points}
              active={selected === o.id}
              remote={names(o.id)}
            />
          ),
      )}
      {link && (
        <path
          stroke={blue}
          strokeDasharray="6 4"
          strokeWidth={2}
          fill="none"
          pointerEvents="none"
          d={`M${edge(link.from, link.to).x} ${edge(link.from, link.to).y} L${link.to.x} ${link.to.y}`}
          markerEnd={`url(#${marker})`}
        />
      )}
    </>
  );
});

// Keep existing point lists out of the hot path when another object moves.
const Ink = memo(function Ink({
  id,
  points,
  active,
  remote,
}: {
  id: string;
  points: Point[];
  active: boolean;
  remote: string;
}) {
  const line = ink(points);
  return (
    <g data-id={id} aria-label="Ink stroke">
      <polyline
        points={line}
        fill="none"
        stroke="transparent"
        vectorEffect="non-scaling-stroke"
        strokeWidth={20}
      />
      <polyline
        points={line}
        fill="none"
        stroke={active ? blue : remote ? "#a4336e" : slate}
        strokeWidth={active ? 5 : 3}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Name names={remote} at={points[0]} />
    </g>
  );
});

export function Cursors({ presence, scale }: { presence: readonly Presence[]; scale: number }) {
  return (
    <>
      {presence.map(
        ({ sessionId, actor, cursor }) =>
          cursor && (
            <g
              key={sessionId}
              pointerEvents="none"
              transform={`translate(${cursor.x} ${cursor.y}) scale(${1 / scale})`}
            >
              <path d="M0 0 L6 20 L10 11 L19 8 Z" fill="#a4336e" stroke="#fff" strokeWidth={1.5} />
              <text
                x={14}
                y={24}
                fill="#a4336e"
                stroke="#fff"
                strokeWidth={4}
                paintOrder="stroke"
                fontWeight={600}
              >
                {actor.id}
              </text>
            </g>
          ),
      )}
    </>
  );
}
