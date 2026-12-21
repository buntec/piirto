import { Blocks, Bot, ExternalLink, FilePlus2 } from "lucide-react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import example from "../fixtures/snapshot.json";
import { Editor, type Snapshot } from "./editor";
import { applyLocal } from "./local";
import styles from "./playground.module.css";
import { connect, type Rejection, type View } from "./session";

function Brand() {
  return (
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
  );
}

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
        <Brand />
        <input
          key={index}
          aria-label="Board title"
          value={titles[index]}
          onChange={(e) => setTitles(titles.map((s, i) => (i === index ? e.target.value : s)))}
        />
        <span className={styles.local}>
          Local · Rev {board.revision}
          {selection.length > 0 ? " · 1 selected" : ""}
        </span>
        <button className={styles.action} type="button" onClick={() => switchBoard(1 - index)}>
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

function Feedback({
  rejected,
  snapshot,
  dismiss,
}: {
  rejected: Rejection;
  snapshot: Snapshot;
  dismiss: () => void;
}) {
  const { error, batch } = rejected;
  const target = snapshot.objects.find((o) => o.id === error.objectId);
  const catchingUp = error.code === "conflict" && snapshot.revision < (error.revision ?? 0);
  const deleted = !catchingUp && error.objectId !== undefined && !target;
  const op = batch.operations[0];
  const draft = op.op === "patch" && op.patch.field === "label" ? op.patch.value : undefined;
  return (
    <div className={styles.failure}>
      <div>
        <div role="alert">
          {error.code === "conflict" ? (
            <>
              <strong>Conflict</strong> ·{" "}
              {deleted ? (
                <>The object was deleted. Your edit conflicts with revision {error.changedAt}.</>
              ) : (
                <>
                  The {error.field ?? "object"} changed at revision {error.changedAt}.
                </>
              )}
              {catchingUp && <> Waiting for revision {error.revision}.</>}
              {!catchingUp && error.field === "label" && target?.type === "rectangle" && (
                <> Current label “{target.label}”.</>
              )}
              {draft !== undefined && <> Your draft “{draft}”.</>} Review the board and edit again.
            </>
          ) : (
            <>
              <strong>Edit rejected</strong> · {error.message}
            </>
          )}
        </div>
        <details>
          <summary>Unapplied edit</summary>
          <pre>{JSON.stringify(batch, null, 2)}</pre>
        </details>
      </div>
      <button className={styles.action} type="button" onClick={dismiss}>
        Dismiss
      </button>
    </div>
  );
}

function Shared({ id, port }: { id: string; port: number }) {
  const [view, render] = useState<View>({ others: [] });
  const [session, setSession] = useState<ReturnType<typeof connect>>();
  useEffect(() => {
    const connection = connect(id, port, render);
    setSession(connection);
    return connection.close;
  }, [id, port]);
  const { board, pending, sessionId, others, rejected, retrying } = view;
  const actor = board?.change?.actor;
  const other = id === "ada" ? "bob" : "ada";
  return (
    <main className={styles.app}>
      <header className={styles.shared}>
        <Brand />
        <ul aria-label="Participants">
          <li title={sessionId}>{id} (you)</li>
          {others.map((p) => (
            <li key={p.sessionId} title={p.sessionId}>
              {p.actor.id}
            </li>
          ))}
        </ul>
        <div className={styles.activity} aria-live="polite">
          <strong data-live={!!sessionId}>
            {sessionId ? "Live" : "Reconnecting…"}
            {pending && (retrying ? " · Retrying…" : " · Saving…")}
          </strong>
          {view.volatile && <span>Keep this tab open until saved</span>}
          {board && <span>Rev {board.snapshot.revision}</span>}
          {actor &&
            (actor.kind === "agent" ? (
              <b>
                <Bot size={16} aria-hidden /> Agent · {actor.id}
              </b>
            ) : (
              <span>by {actor.id}</span>
            ))}
        </div>
        <a
          className={styles.action}
          href={`?id=${other}&port=${port}`}
          target="_blank"
          rel="noopener"
        >
          Open as {other} <ExternalLink size={15} aria-hidden />
        </a>
      </header>
      <div className={styles.surface}>
        {session && board ? (
          <>
            <Editor
              snapshot={board.snapshot}
              presence={others}
              readOnly={!sessionId || !!pending || !!rejected}
              onEdit={session.edit}
              onSelectionChange={session.select}
              onCursorChange={session.point}
            />
            {rejected && (
              <Feedback rejected={rejected} snapshot={board.snapshot} dismiss={session.dismiss} />
            )}
          </>
        ) : (
          <p>Waiting for the shared board at 127.0.0.1:{port}…</p>
        )}
      </div>
    </main>
  );
}

const root = document.getElementById("root");
const params = new URLSearchParams(location.search);
const id = params.get("id") ?? "ada";
const port = Number(import.meta.env.VITE_PIIRTO_PORT ?? params.get("port") ?? 8787);
const shared = params.has("id") || import.meta.env.VITE_PIIRTO_PORT;
if (root) {
  if (shared) document.title = `${id} · Shared board · piirto`;
  createRoot(root).render(
    !shared ? (
      <Playground />
    ) : /^[A-Za-z0-9_.-]{1,64}$/.test(id) && Number.isInteger(port) && port > 0 && port <= 65535 ? (
      <Shared id={id} port={port} />
    ) : (
      <p>Invalid participant ID or host port.</p>
    ),
  );
}
