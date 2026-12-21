# SVG editor

Start the [local playground](../README.md#local-editor-playground) with Node.js 24 and npm.
The example board starts at revision 1 with two labeled rectangles, an arrow
and an ink stroke. Switching boards keeps both documents and their local
titles until reload. Each board opens with a fresh view.

## Controls

- Choose **Rectangle** and click for a 160 by 80 box or drag for a custom
  size. Enter a label and press Enter or leave the field to submit both
  together. Shift+Enter inserts a line break. Escape cancels.
  Double-click a box or use **Edit label** to rename.
- Choose **Arrow** and click two different rectangles in order, or drag
  from one to the other. Move either box to move the attached end.
- Choose **Ink** and drag to draw. Use **Select** to drag boxes and strokes.
  Select any object and use **Delete** to remove it. Removing a box also
  removes its arrows.
- Use **Pan** or drag with the middle button. Scroll to zoom around the
  pointer, use the zoom buttons to zoom around the center, or click the
  percentage to reset the camera.
- Tab to the toolbar, use Left and Right to find a tool and Enter or Space
  to activate it. Tab to the board. Use `[` and `]` to cycle objects,
  arrow keys to move the selection or pan with no selection, and Delete
  or Backspace to remove. Enter edits the selected box, places a centered
  box with **Rectangle**, or chooses each endpoint with **Arrow**.
  Holding an arrow key previews a move. Releasing it or leaving the board
  submits one edit. Escape cancels a drawing or move and returns to **Select**.

## Host interface

Import `Editor` and the [v1 types](../web/editor/model.ts) from
`web/editor` in a React app with TypeScript and CSS Modules. The component
fills a sized parent. Serve over loopback or HTTPS for `crypto.randomUUID()`.
For example, in a file under `web/` the host can render a board like this.

```tsx
import { Editor, type EditorProps } from "./editor";

export function BoardPanel(props: EditorProps) {
  return (
    <div style={{ height: 600 }}>
      <Editor {...props} />
    </div>
  );
}
```

| Prop | Host responsibilities |
| --- | --- |
| `snapshot` | Supply the latest confirmed [Snapshot](board.md). Replace it immutably as edits arrive. Keep the editor mounted for updates to the same board. |
| `readOnly` | Optional. Prevent starting new edits while waiting for the host. Selection and navigation stay available. An existing gesture or label draft can still finish and emit its original batch. |
| `presence` | Optionally supply remote sessions with `sessionId`, `actor`, `cursor` in board units or null, and `selection` IDs. Exclude the local session. |
| `onEdit(batch)` | Submit the exact batch to the Rust authority under the host's actor. Handle errors and retries in the host. The editor emits one operation per completed edit and renders the supplied snapshot after preview. |
| `onSelectionChange(ids)` | Store and publish the local selection. The initial selection is empty. The list contains at most one ID and clears when the object disappears. |
| `onCursorChange(point)` | Optionally collect pointer moves in board units and null on leave. Throttle network sends in the host. |

Keep tool, camera and draft state local. A move previews only the position
or points from the initial read over the latest document. Connectors follow
the preview. Deleting the target remotely cancels the move. Other updates
leave its starting revision intact so Rust can detect competing writes.
An arrow uses the revision visible when the destination is chosen. Both
rectangles must exist at that revision, even if the destination appeared
after the first click.

[The playground](../web/playground.tsx) defaults to a synchronous
[local adapter](../web/local.ts) during development. For the
[shared demo](demo.md), the [session adapter](../web/session.ts) sends the
original batch to Rust and renders live snapshots. To develop against an
already running host with `PIIRTO_UI_PORT=5173`, run
`npm run dev -- --port 5173 --strictPort` in `web/` and open
`http://127.0.0.1:5173/?id=ada&port=8787`.

## Checks

After `npm ci`, run these in `web/`. Playwright starts a loopback Vite
server on port 5289 for Chromium. The shared tests require stable Rust
and run isolated hosts on free ports. Use `npm test -- editor.spec.ts` for
only the standalone editor. On a fresh Linux runner use
`npx playwright install --with-deps chromium` for system libraries.

```sh
npm run lint
npm run build
npx playwright install chromium
npm test
```
