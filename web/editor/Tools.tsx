import {
  Hand,
  Minus,
  MousePointer2,
  MoveUpRight,
  PenLine,
  Plus,
  RectangleHorizontal,
  Trash2,
  Type,
} from "lucide-react";
import styles from "./editor.module.css";
import type { BoardObject } from "./model";

const tools = [
  ["select", "Select", MousePointer2],
  ["rectangle", "Rectangle", RectangleHorizontal],
  ["arrow", "Arrow", MoveUpRight],
  ["ink", "Ink", PenLine],
  ["pan", "Pan", Hand],
] as const;
export type Tool = (typeof tools)[number][0];

export function Toolbar({
  tool,
  choose,
  rename,
  remove,
  selected,
  readOnly,
}: {
  tool: Tool;
  choose: (tool: Tool) => void;
  rename: () => void;
  remove: () => void;
  selected?: BoardObject;
  readOnly: boolean;
}) {
  return (
    <div
      role="toolbar"
      aria-label="Board tools"
      className={styles.tools}
      onKeyDown={(e) => {
        if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
        const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled")];
        const i = buttons.indexOf(e.target as HTMLButtonElement);
        buttons[(i + (e.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length].focus();
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {tools.map(([value, name, Icon]) => (
        <button
          type="button"
          key={value}
          title={name}
          aria-label={name}
          aria-pressed={tool === value}
          disabled={readOnly && value !== "select" && value !== "pan"}
          tabIndex={(readOnly && tool !== "pan" ? "select" : tool) === value ? 0 : -1}
          onClick={() => choose(value)}
        >
          <Icon aria-hidden size={19} />
          <span>{name}</span>
        </button>
      ))}
      <i aria-hidden />
      <button
        type="button"
        aria-label="Edit label"
        title="Edit label"
        tabIndex={-1}
        disabled={readOnly || selected?.type !== "rectangle"}
        onClick={rename}
      >
        <Type aria-hidden size={19} />
      </button>
      <button
        type="button"
        aria-label="Delete"
        title="Delete"
        tabIndex={-1}
        disabled={readOnly || !selected}
        onClick={remove}
      >
        <Trash2 aria-hidden size={18} />
      </button>
    </div>
  );
}

export function Zoom({ scale, change }: { scale: number; change: (factor: number) => void }) {
  return (
    <fieldset className={styles.zoom} aria-label="View">
      <button
        type="button"
        aria-label="Zoom out"
        disabled={scale <= 0.25}
        onClick={() => change(0.8)}
      >
        <Minus aria-hidden size={17} />
      </button>
      <button
        type="button"
        title="Reset view"
        aria-label={`Reset view, ${Math.round(scale * 100)}%`}
        onClick={() => change(0)}
      >
        {Math.round(scale * 100)}%
      </button>
      <button type="button" aria-label="Zoom in" disabled={scale >= 4} onClick={() => change(1.25)}>
        <Plus aria-hidden size={17} />
      </button>
    </fieldset>
  );
}

export function Empty({ add }: { add: () => void }) {
  return (
    <div className={styles.empty}>
      <svg
        width="240"
        height="116"
        viewBox="0 0 240 116"
        fill="none"
        stroke="#26344c"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
      >
        <g transform="rotate(-9 59 53)">
          <rect x="20" y="31" width="78" height="54" rx="9" fill="#26344c" />
          <rect x="17" y="27" width="78" height="54" rx="9" fill="#ffdf79" />
          <path d="M34 49q21-2 44 0M34 59q15-1 30 0" />
        </g>
        <path d="M104 54q30-24 49 3m-14-3 15 5-2-14" />
        <g transform="rotate(8 191 73)">
          <rect x="161" y="52" width="62" height="47" rx="9" fill="#26344c" />
          <rect x="158" y="48" width="62" height="47" rx="9" fill="#a7e6ce" />
          <path d="M178 72l7 7 15-17" strokeWidth="3" />
        </g>
        <path stroke="#295de8" d="M179 29l-5-13m15 11 4-19m6 24 11-10M28 97l-7 9m-1-15-12 3" />
        <path d="M85 71l35 16-16 4-8 16Z" fill="#4678ff" stroke="#2346a7" />
      </svg>
      <strong>Start with a rectangle</strong>
      <p>Give it a label, then connect it to another.</p>
      <button type="button" onClick={add}>
        <Plus aria-hidden size={18} />
        Add rectangle
      </button>
    </div>
  );
}
