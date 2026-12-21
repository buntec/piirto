import type { Batch, Snapshot } from "./editor";

// Playground and test projection of known-good edits. No validation, history or conflict resolution.
export function applyLocal(snapshot: Snapshot, batch: Batch): Snapshot {
  let objects = snapshot.objects;
  for (const operation of batch.operations) {
    switch (operation.op) {
      case "create":
        objects = [...objects, operation.object];
        break;
      case "delete":
        objects = objects.filter(
          (o) =>
            o.id !== operation.id &&
            (o.type !== "arrow" ||
              (o.endpoints.from !== operation.id && o.endpoints.to !== operation.id)),
        );
        break;
      case "patch": {
        const { field, value } = operation.patch;
        objects = objects.map((o) => (o.id === operation.id ? { ...o, [field]: value } : o));
        break;
      }
    }
  }
  return { ...snapshot, revision: snapshot.revision + 1, objects };
}
