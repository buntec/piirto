import { createRoot } from "react-dom/client";
import fixture from "../../fixtures/snapshot.json";
import { type Batch, Editor, type Point, type Presence, type Snapshot } from "../editor";
import { applyLocal } from "../local";

const mount = document.querySelector("main");
if (!mount) throw new Error("No test mount");
const root = createRoot(mount);
const host = {
  snapshot: fixture as Snapshot,
  presence: [] as Presence[],
  edits: [] as Batch[],
  cursor: null as Point | null,
  selection: [] as string[],
  render() {
    root.render(
      <Editor
        snapshot={host.snapshot}
        presence={host.presence}
        onCursorChange={(point) => {
          host.cursor = point;
        }}
        onSelectionChange={(ids) => {
          host.selection = ids;
        }}
        onEdit={(batch) => {
          host.edits.push(batch);
          host.apply(batch);
        }}
      />,
    );
  },
  apply(batch: Batch) {
    host.snapshot = applyLocal(host.snapshot, batch);
    host.render();
  },
};
declare global {
  interface Window {
    host: typeof host;
  }
}
window.host = host;
host.render();
