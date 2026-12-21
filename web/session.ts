import type { Batch, Point, Presence, Snapshot } from "./editor";

type Change = { actor: Presence["actor"]; revision: number; requestId: string };
type Board = { snapshot: Snapshot; change: Change | null };
type Roster = { participants: Presence[] };
type Frame =
  | ({ type: "hello"; sessionId: string } & Board & Roster)
  | ({ type: "board" } & Board)
  | ({ type: "presence" } & Roster);

export type Rejection = {
  batch: Batch;
  error: {
    code: string;
    message: string;
    objectId?: string;
    field?: string;
    changedAt?: number;
    revision?: number;
  };
};

export type View = {
  board?: Board;
  sessionId?: string;
  others: Presence[];
  pending?: Batch;
  rejected?: Rejection;
  retrying?: boolean;
  volatile?: boolean;
};

// One tab, one actor. Only hello/board frames advance the document. Keep
// the original request until its effect is visible or the host rejects it.
export function connect(id: string, port: number, render: (view: View) => void) {
  const host = `127.0.0.1:${port}`;
  const key = `piirto:${host}:${id}`;
  let view: View = { others: [] };
  try {
    const saved = sessionStorage.getItem(key);
    if (saved) view = { ...view, ...JSON.parse(saved) };
  } catch {
    view.volatile = true;
  }
  let socket: WebSocket;
  let reconnect: number | undefined;
  let backoff = 250;
  let sending: AbortController | undefined;
  let receipt: number | undefined;
  let retry: number | undefined;
  let cursorTimer: number | undefined;
  let cursor: Point | null = null;
  let selection: string[] = [];

  function update(fields: Partial<View>) {
    view = { ...view, ...fields };
    render(view);
  }

  function remember(pending?: Batch, rejected?: Rejection) {
    try {
      if (pending || rejected) sessionStorage.setItem(key, JSON.stringify({ pending, rejected }));
      else sessionStorage.removeItem(key);
    } catch {
      // A full or disabled tab store must not interrupt the live session.
      view = { ...view, volatile: true };
    }
    update({ pending, rejected, retrying: false });
  }

  function publish() {
    clearTimeout(cursorTimer);
    cursorTimer = undefined;
    if (view.sessionId && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ cursor, selection }));
    }
  }

  function matches(change: Change | null) {
    return (
      change?.actor.kind === "human" &&
      change.actor.id === id &&
      change.requestId === view.pending?.requestId
    );
  }

  function stopRequest() {
    clearTimeout(retry);
    sending?.abort();
    sending = undefined;
  }

  function settle(rejected?: Rejection) {
    stopRequest();
    receipt = undefined;
    remember(undefined, rejected);
  }

  async function submit() {
    const batch = view.pending;
    if (!batch || !view.sessionId || sending) return;
    const controller = new AbortController();
    sending = controller;
    try {
      const response = await fetch(`http://${host}/api/batches?id=${id}&kind=human`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(batch),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      });
      const result = await response.json();
      // A live event or disconnect may have already ended this attempt.
      if (controller.signal.aborted) return;
      if (!response.ok) {
        settle({ batch, error: result });
        return;
      }
      if (!matches(result.change)) throw new Error("Unrecognized receipt");
      receipt = result.change.revision;
      if (view.board && view.board.snapshot.revision >= result.change.revision) settle();
      // A missing live frame needs a fresh hello, never a synthetic snapshot.
      else retry = window.setTimeout(() => socket.close(), 5000);
    } catch {
      if (controller.signal.aborted) return;
      sending = undefined;
      update({ retrying: true });
      retry = window.setTimeout(submit, 1000);
    }
  }

  function receive(frame: Frame) {
    if (frame.type !== "board") {
      const sessionId = frame.type === "hello" ? frame.sessionId : view.sessionId;
      const others = frame.participants.filter((p) => p.sessionId !== sessionId);
      if (frame.type === "presence") return update({ others });
      view = { ...view, sessionId, others };
    }
    const { snapshot, change } = frame;
    view = { ...view, board: { snapshot, change } };
    if (matches(change) || (receipt !== undefined && snapshot.revision >= receipt)) settle();
    else render(view);
    if (frame.type === "hello") {
      backoff = 250;
      publish();
      void submit();
    }
  }

  function open() {
    socket = new WebSocket(`ws://${host}/api/live?id=${id}`);
    socket.onmessage = (event) => receive(JSON.parse(event.data));
    socket.onclose = () => {
      stopRequest();
      cursor = null;
      update({ sessionId: undefined, others: [] });
      reconnect = window.setTimeout(open, backoff);
      backoff = Math.min(5000, backoff * 2);
    };
  }

  open();
  render(view);
  return {
    edit(batch: Batch) {
      if (view.pending || view.rejected) return;
      remember(batch);
      void submit();
    },
    dismiss: () => settle(),
    select(ids: string[]) {
      selection = ids;
      publish();
    },
    point(point: Point | null) {
      cursor = point;
      cursorTimer ??= window.setTimeout(publish, 50);
    },
    close() {
      stopRequest();
      clearTimeout(cursorTimer);
      clearTimeout(reconnect);
      socket.onclose = socket.onmessage = null;
      socket.close();
    },
  };
}
