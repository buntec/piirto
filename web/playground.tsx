import { Blocks, FilePlus2 } from "lucide-react";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import example from "../fixtures/snapshot.json";
import { Editor, type Snapshot } from "./editor";
import { applyLocal } from "./local";
import styles from "./playground.module.css";

function Playground() {
  const [boards, setBoards] = useState<Snapshot[]>([
    { version: 1, revision: 0, objects: [] },
    example as Snapshot,
  ]);
  const [titles, setTitles] = useState(["Untitled board", "API diagram"]);
  const [index, switchBoard] = useState(0);
  const [selection, setSelection] = useState<string[]>([]);
  const board = boards[index];
  return (
    <main className={styles.app}>
      <header>
        <h1>
          <svg viewBox="0 0 32 32" width="32" height="32" aria-hidden>
            <rect width="32" height="32" rx="9" fill="#2658df" />
            <path
              d="M7 18 C25 -7 5 30 14 22 S26 12 24 18 L22 23"
              stroke="white"
              fill="none"
              strokeWidth="2.8"
              strokeLinecap="round"
            />
          </svg>
          piirto
        </h1>
        <input
          key={index}
          aria-label="Board title"
          value={titles[index]}
          onChange={(e) => setTitles(titles.map((s, i) => (i === index ? e.target.value : s)))}
        />
        <span>
          Local · Rev {board.revision}
          {selection.length > 0 ? " · 1 selected" : ""}
        </span>
        <button type="button" onClick={() => switchBoard(1 - index)}>
          {index ? <FilePlus2 size={16} aria-hidden /> : <Blocks size={16} aria-hidden />}
          {index ? "My board" : "Try example"}
        </button>
      </header>
      <Editor
        key={index}
        snapshot={board}
        onSelectionChange={setSelection}
        onEdit={(batch) =>
          setBoards((current) => current.map((s, i) => (i === index ? applyLocal(s, batch) : s)))
        }
      />
    </main>
  );
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<Playground />);
