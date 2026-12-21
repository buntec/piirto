import {
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import styles from "./editor.module.css";
import { box, type Camera, home, localPoint, move, rectangleAt, world, zoom } from "./geometry";
import type { EditorProps, Operation, Point, Presence, Rectangle, Stroke } from "./model";
import { Cursors, ink, Scene } from "./Scene";
import { Empty, type Tool, Toolbar, Zoom } from "./Tools";

// A numeric pointer ID or the arrow key held for a keyboard move.
type Gesture = { input: number | string; revision: number; start: Point; end: Point } & (
  | { kind: "pan"; camera: Camera }
  | { kind: "rectangle" }
  | { kind: "arrow"; fromId: string }
  | { kind: "ink"; points: Point[] }
  | { kind: "move"; original: Rectangle | Stroke }
);
type Label = { box: Rectangle; revision: number; creating: boolean };
const directions: Record<string, Point> = {
  ArrowLeft: { x: -8, y: 0 },
  ArrowRight: { x: 8, y: 0 },
  ArrowUp: { x: 0, y: -8 },
  ArrowDown: { x: 0, y: 8 },
};

const nobody: Presence[] = [];

export function Editor({
  snapshot,
  readOnly = false,
  presence = nobody,
  onEdit,
  onSelectionChange,
  onCursorChange,
}: EditorProps) {
  const { revision, objects } = snapshot;
  const canvas = useRef<SVGSVGElement>(null);
  const [camera, setCamera] = useState(home);
  const [tool, setTool] = useState<Tool>("select");
  const [selection, select] = useState<string>();
  const selected = objects.find((o) => o.id === selection);
  const cancelLabel = useRef(false);
  const [label, setLabel] = useState<Label>();
  const [source, setSource] = useState<string>();
  const [preview, setPreview] = useState<Gesture>();
  // Keep the last samples available on pointerup even before React paints.
  const active = useRef<Gesture>(undefined);
  const update = useCallback((gesture?: Gesture) => {
    active.current = gesture;
    setPreview(gesture);
  }, []);

  const announceSelection = useEffectEvent(onSelectionChange);
  const selectedId = selected?.id;
  useEffect(() => {
    announceSelection(selectedId ? [selectedId] : []);
  }, [selectedId]);

  function rectangle(id?: string) {
    return objects.find((o): o is Rectangle => o.type === "rectangle" && o.id === id);
  }
  const editing = label?.creating ? label.box : rectangle(label?.box.id);
  const from = rectangle(source);
  useLayoutEffect(() => {
    // Remote deletion unmounts the focused field without a blur event.
    if (!label || editing) return;
    setLabel(undefined);
    const svg = canvas.current;
    if (svg && svg.ownerDocument.activeElement === svg.ownerDocument.body)
      svg.focus({ preventScroll: true });
  }, [editing, label]);

  useEffect(() => {
    if (!from) setSource(undefined);
    if (
      (active.current?.kind === "move" && !selectedId) ||
      (active.current?.kind === "arrow" && !from)
    )
      update();
  }, [from, selectedId, update]);

  function submit(operation: Operation, baseRevision = revision) {
    onEdit({ requestId: crypto.randomUUID(), baseRevision, operations: [operation] });
  }
  function choose(next: Tool) {
    update();
    setSource(undefined);
    setTool(next);
    if (next !== "select" && next !== "pan") select(undefined);
  }
  function midpoint() {
    return {
      x: (canvas.current?.clientWidth ?? 0) / 2,
      y: (canvas.current?.clientHeight ?? 0) / 2,
    };
  }
  const wheel = useEffectEvent((event: WheelEvent) => {
    if (!canvas.current || label || !event.deltaY) return;
    event.preventDefault();
    if (active.current) return;
    const point = localPoint(canvas.current, event);
    setCamera((c) => zoom(c, point, event.deltaY < 0 ? 1.1 : 1 / 1.1));
  });
  useEffect(() => {
    const node = canvas.current;
    const listener = (e: WheelEvent) => wheel(e);
    node?.addEventListener("wheel", listener, { passive: false });
    return () => node?.removeEventListener("wheel", listener);
  }, []);

  function createBox(start: Point, end = start, base = revision) {
    choose("select");
    const rectangle: Rectangle = {
      type: "rectangle",
      id: crypto.randomUUID(),
      ...box(start, end),
      label: "",
    };
    setLabel({ box: rectangle, creating: true, revision: base });
  }
  function rename() {
    if (!readOnly && selected?.type === "rectangle") {
      choose("select");
      setLabel({ box: selected, creating: false, revision });
    }
  }
  function save(value: string) {
    setLabel(undefined);
    if (cancelLabel.current || !label || !editing) return;
    if (label.creating) {
      submit({ op: "create", object: { ...label.box, label: value } }, label.revision);
      select(label.box.id);
    } else if (value !== label.box.label.replace(/\r\n?/g, "\n")) {
      // A textarea normalizes line breaks even when the user made no changes.
      submit({ op: "patch", id: label.box.id, patch: { field: "label", value } }, label.revision);
    }
  }
  function remove() {
    if (readOnly || !selected) return;
    canvas.current?.focus({ preventScroll: true });
    submit({ op: "delete", id: selected.id });
  }

  function down(e: PointerEvent<SVGSVGElement>) {
    if (active.current || !e.isPrimary || (e.button !== 0 && e.button !== 1)) return;
    const svg = e.currentTarget;
    svg.focus({ preventScroll: true });
    const local = localPoint(svg, e);
    const start = world(local, camera);
    const base = { input: e.pointerId, revision, start, end: start };
    const targetElement = (e.target as Element).closest("[data-id]");
    const id = svg.contains(targetElement) ? targetElement?.getAttribute("data-id") : null;
    const hit = objects.find((o) => o.id === id);
    if (tool === "pan" || e.button === 1) {
      update({ ...base, kind: "pan", camera, start: local, end: local });
    } else if (tool === "select") {
      select(hit?.id);
      // Blurring the label may have started a save. Honor this selection
      // without starting a second edit against the previous snapshot.
      if (label || readOnly || !hit || hit.type === "arrow") return;
      update({ ...base, kind: "move", original: hit });
    } else if (readOnly) {
      return;
    } else if (tool === "arrow") {
      const target = rectangleAt(objects, start);
      if (!target) {
        setSource(undefined);
        return;
      }
      const fromId = source ?? target.id;
      setSource(fromId);
      update({ ...base, kind: "arrow", fromId });
    } else if (tool === "rectangle") {
      update({ ...base, kind: tool });
    } else {
      update({ ...base, kind: "ink", points: [start] });
    }
    svg.setPointerCapture(e.pointerId);
  }

  function track(e: PointerEvent<SVGSVGElement>) {
    const g = active.current;
    if (!g || e.pointerId !== g.input) return;
    const local = localPoint(e.currentTarget, e);
    if (g.kind === "pan") {
      setCamera({
        ...g.camera,
        x: g.camera.x + local.x - g.start.x,
        y: g.camera.y + local.y - g.start.y,
      });
      return g;
    }
    const end = world(local, camera);
    if (g.kind === "ink" && (end.x !== g.end.x || end.y !== g.end.y)) {
      return { ...g, end, points: [...g.points, end] };
    }
    return { ...g, end };
  }
  function up(e: PointerEvent<SVGSVGElement>) {
    const g = track(e);
    if (!g) return;
    finish(g);
  }

  function finish(g: Gesture) {
    update();
    const { start, end, revision: base } = g;
    switch (g.kind) {
      case "move": {
        if (!objects.some((o) => o.id === g.original.id)) return;
        const delta = { x: end.x - start.x, y: end.y - start.y };
        if (Math.hypot(delta.x, delta.y) * camera.scale >= 2)
          submit({ op: "patch", id: g.original.id, patch: move(g.original, delta) }, base);
        break;
      }
      case "rectangle":
        createBox(start, end, base);
        break;
      case "ink":
        if (g.points.length > 1)
          submit(
            { op: "create", object: { type: "stroke", id: crypto.randomUUID(), points: g.points } },
            base,
          );
        break;
      case "arrow": {
        const origin = rectangle(g.fromId);
        const target = rectangleAt(objects, end);
        if (origin && target) connect(origin, target);
        break;
      }
    }
  }

  function connect(origin: Rectangle, target: Rectangle) {
    if (target.id === origin.id) return;
    const id = crypto.randomUUID();
    // The destination can arrive after the first click. Both IDs must exist at the base.
    submit({
      op: "create",
      object: { type: "arrow", id, endpoints: { from: origin.id, to: target.id } },
    });
    choose("select");
    select(id);
  }

  function escapeTool(e: KeyboardEvent<HTMLDivElement>) {
    if (
      e.key !== "Escape" ||
      e.altKey ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      e.nativeEvent.isComposing
    )
      return;
    e.preventDefault();
    e.stopPropagation();
    choose("select");
    select(undefined);
    canvas.current?.focus({ preventScroll: true });
  }

  function finishKeyboardMove(key?: string) {
    const g = active.current;
    if (g?.kind === "move" && typeof g.input === "string" && (!key || key === g.input)) finish(g);
  }

  function keyboard(e: KeyboardEvent<SVGSVGElement>) {
    if (e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return;
    const key = e.key;
    const g = active.current;
    if (g && g.input !== key) return;
    if (key === "Delete" || key === "Backspace") remove();
    else if (key === "Enter") {
      if (readOnly) return;
      if (tool === "rectangle") createBox(world(midpoint(), camera));
      else if (tool === "arrow" && selected?.type === "rectangle") {
        if (from) connect(from, selected);
        else setSource(selected.id);
      } else rename();
    } else if ((key === "[" || key === "]") && objects.length) {
      const choices = tool === "arrow" ? objects.filter((o) => o.type === "rectangle") : objects;
      if (!choices.length) return;
      const index = choices.findIndex((o) => o.id === selectedId);
      const next =
        index < 0 ? (key === "]" ? 0 : choices.length - 1) : index + (key === "]" ? 1 : -1);
      select(choices[(next + choices.length) % choices.length].id);
    } else if (key in directions) {
      const delta = directions[key];
      if (tool === "pan" || !selected)
        setCamera({ ...camera, x: camera.x + delta.x, y: camera.y + delta.y });
      else if (selected.type !== "arrow" && (!readOnly || g)) {
        if (g?.kind === "move") {
          update({ ...g, end: { x: g.end.x + delta.x, y: g.end.y + delta.y } });
        } else if (!e.repeat) {
          update({
            kind: "move",
            input: key,
            revision,
            original: selected,
            start: { x: 0, y: 0 },
            end: delta,
          });
        }
      }
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }

  // Overlay only the moving field. New labels, sizes, connectors and unrelated edits stay live.
  const scene =
    preview?.kind === "move"
      ? objects.map((o) => {
          if (o.id !== preview.original.id) return o;
          const { start, end, original } = preview;
          const { field, value } = move(original, { x: end.x - start.x, y: end.y - start.y });
          return { ...o, [field]: value };
        })
      : objects;
  const draft =
    preview?.kind === "rectangle"
      ? box(preview.start, preview.end)
      : label?.creating
        ? label.box
        : undefined;
  function hint() {
    if (label) return "Enter to save · Esc to cancel";
    if (readOnly) return "View only · Middle-drag to pan";
    if (tool === "arrow")
      return from
        ? "Choose the destination rectangle"
        : "Connect two rectangles by clicking each one";
    if (tool === "rectangle") return "Click or drag to place a rectangle";
    if (tool === "ink") return "Drag to draw · Esc to select";
    if (tool === "pan") return "Drag to pan · Esc to select";
    if (selected?.type === "rectangle") return "Drag to move · Double-click to edit";
    return selected ? "Delete to remove" : "Scroll to zoom · Middle-drag to pan";
  }

  const labelWidth = Math.max(140, (editing?.size.width ?? 0) * camera.scale);
  const labelInset = `min(50%, ${labelWidth / 2 + 8}px)`;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Delegate Escape from focusable editor controls without adding another tab stop.
    <div className={styles.editor} onKeyDown={escapeTool}>
      <Toolbar
        tool={tool}
        choose={choose}
        rename={rename}
        remove={remove}
        selected={selected}
        readOnly={readOnly}
      />
      <svg
        className={styles.canvas}
        ref={canvas}
        role="application"
        aria-label="Board"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: The drawing surface handles keyboard editing.
        tabIndex={0}
        aria-description="Use brackets to cycle objects, arrow keys to move, Enter to edit a rectangle, Delete to remove."
        style={{
          backgroundPosition: `${camera.x}px ${camera.y}px`,
          backgroundSize: `${24 * camera.scale}px ${24 * camera.scale}px`,
        }}
        data-tool={tool}
        onKeyDown={keyboard}
        onKeyUp={(e) => finishKeyboardMove(e.key)}
        onBlur={() => finishKeyboardMove()}
        onPointerDown={down}
        onPointerLeave={() => onCursorChange?.(null)}
        onPointerMove={(e) => {
          if (e.isPrimary && onCursorChange) {
            const g = active.current;
            onCursorChange(
              g?.kind === "pan"
                ? world(g.start, g.camera)
                : world(localPoint(e.currentTarget, e), camera),
            );
          }
          const next = track(e);
          if (next) update(next);
        }}
        onPointerUp={up}
        onPointerCancel={(e) => {
          if (active.current?.input === e.pointerId) {
            update();
            setSource(undefined);
          }
        }}
        onLostPointerCapture={(e) => {
          if (active.current?.input === e.pointerId) update();
        }}
        onDoubleClick={() => {
          if (tool === "select") rename();
        }}
      >
        <g transform={`translate(${camera.x} ${camera.y}) scale(${camera.scale})`}>
          <Scene
            objects={scene}
            selected={selectedId ?? from?.id}
            presence={presence}
            link={preview?.kind === "arrow" && from ? { from, to: preview.end } : undefined}
          />
          {draft && (
            <rect
              {...draft.position}
              {...draft.size}
              rx={10}
              stroke="#295de8"
              fill="#e1ecff"
              strokeDasharray="5 4"
            />
          )}
          {preview?.kind === "ink" && (
            <polyline
              points={ink(preview.points)}
              fill="none"
              stroke="#303c56"
              strokeWidth={3}
              strokeLinecap="round"
            />
          )}
          <Cursors presence={presence} scale={camera.scale} />
        </g>
      </svg>
      {editing && label && (
        <textarea
          rows={2}
          className={styles.label}
          aria-label="Rectangle label"
          style={{
            left: `clamp(${labelInset}, ${camera.x + (editing.position.x + editing.size.width / 2) * camera.scale}px, 100% - ${labelInset})`,
            top: `clamp(36px, ${camera.y + (editing.position.y + editing.size.height / 2) * camera.scale}px, 100% - 36px)`,
            width: labelWidth,
          }}
          ref={focusLabel}
          defaultValue={label.box.label}
          placeholder="Type a label"
          onBlur={(e) => save(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if ((e.key === "Enter" && !e.shiftKey) || e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              cancelLabel.current = e.key === "Escape";
              canvas.current?.focus({ preventScroll: true });
              cancelLabel.current = false;
            }
          }}
        />
      )}
      {!readOnly && !objects.length && tool === "select" && !label && !preview && (
        <Empty add={() => createBox(world(midpoint(), camera))} />
      )}
      <div className={styles.hint} role="status">
        {hint()}
      </div>
      <Zoom
        scale={camera.scale}
        change={(factor) => {
          if (!active.current) setCamera(factor ? zoom(camera, midpoint(), factor) : home);
        }}
      />
    </div>
  );
}

function focusLabel(input: HTMLTextAreaElement | null) {
  input?.focus({ preventScroll: true });
  input?.select();
}
