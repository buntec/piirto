export type Point = { x: number; y: number };
type Size = { width: number; height: number };
type Endpoints = { from: string; to: string };
export type Rectangle = {
  type: "rectangle";
  id: string;
  position: Point;
  size: Size;
  label: string;
};
export type Stroke = { type: "stroke"; id: string; points: Point[] };
export type Arrow = { type: "arrow"; id: string; endpoints: Endpoints };
export type BoardObject = Rectangle | Stroke | Arrow;

export type Snapshot = { version: 1; revision: number; objects: BoardObject[] };
export type Patch =
  | { field: "position"; value: Point }
  | { field: "points"; value: Point[] }
  | { field: "label"; value: string }
  | { field: "size"; value: Size }
  | { field: "endpoints"; value: Endpoints };
export type Operation =
  | { op: "create"; object: BoardObject }
  | { op: "delete"; id: string }
  | { op: "patch"; id: string; patch: Patch };
export type Batch = { requestId: string; baseRevision: number; operations: Operation[] };
export type Presence = {
  sessionId: string;
  actor: { id: string; kind: "human" | "agent" };
  cursor: Point | null;
  selection: readonly string[];
};
export type EditorProps = {
  snapshot: Snapshot;
  readOnly?: boolean;
  presence?: readonly Presence[];
  onEdit: (batch: Batch) => void;
  onCursorChange?: (point: Point | null) => void;
  onSelectionChange: (ids: string[]) => void;
};
