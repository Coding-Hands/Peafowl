import { useEffect, useMemo, useRef } from "react";
import { ArrowDown, ArrowUp, Eraser, Info, Loader2, Square, TriangleExclamationPoint } from "lucide-react";
import { formatJson, parseSse } from "../lib/http";
import { cn } from "../lib/utils";
import { useEditors, type Editor, type WsLogEntry } from "../store/editors";
import { Button } from "./ui";

const time = (at: number) => {
  const d = new Date(at);
  return `${d.toLocaleTimeString([], { hour12: false })}.${String(d.getMilliseconds()).padStart(3, "0")}`;
};

/** Pretty-prints JSON text; other text is returned as is. */
const pretty = (text: string) => (/^\s*[[{]/.test(text) ? (formatJson(text) ?? text) : text);

/** Server-sent events parsed from event-stream text. */
export function EventList({ text, live = false }: { text: string; live?: boolean }) {
  const { events, pending } = useMemo(() => parseSse(text), [text]);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (live) end.current?.scrollIntoView({ block: "end" });
  }, [live, events.length]);
  if (!events.length && !pending) return <p className="p-3 text-muted">No events yet.</p>;
  return (
    <div className="selectable text-xs">
      <ol aria-label="Events">
        {events.map((e, i) => (
          <li key={i} className="border-b border-line px-3 py-1.5">
            <div className="flex gap-2 text-muted">
              <span className="font-mono font-semibold text-accent">{e.event}</span>
              {e.id !== null && <span>id {e.id}</span>}
              {e.retry !== null && <span>retry {e.retry} ms</span>}
            </div>
            {e.data && <pre className="font-mono break-words whitespace-pre-wrap">{pretty(e.data)}</pre>}
          </li>
        ))}
      </ol>
      {pending.trim() && <pre className="px-3 py-1.5 font-mono whitespace-pre-wrap text-muted">{pending}</pre>}
      <div ref={end} />
    </div>
  );
}

/** Shown while an event stream is being received. */
export function LiveStream({ tabKey, editor }: { tabKey: string; editor: Editor }) {
  const cancel = useEditors((s) => s.cancel);
  const count = useMemo(() => parseSse(editor.stream).events.length, [editor.stream]);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-1.5 text-xs" role="status">
        <Loader2 className="size-3.5 animate-spin text-muted" />
        Receiving events… {count} so far
        <Button className="ml-auto h-7 text-xs" onClick={() => cancel(tabKey)}>
          <Square className="size-3" /> Stop
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <EventList text={editor.stream} live />
      </div>
    </div>
  );
}

const DIR_ICON: Record<WsLogEntry["dir"], React.ReactNode> = {
  in: <ArrowDown className="size-3.5 text-ok" aria-label="Received" />,
  out: <ArrowUp className="size-3.5 text-info" aria-label="Sent" />,
  info: <Info className="size-3.5 text-muted" aria-label="Info" />,
  error: <TriangleExclamationPoint className="size-3.5 text-danger" aria-label="Error" />,
};

/** WebSocket connection status and message log. */
export function WsPanel({ tabKey, editor }: { tabKey: string; editor: Editor }) {
  const clearLog = useEditors((s) => s.clearLog);
  const ws = editor.ws;
  const end = useRef<HTMLDivElement>(null);
  const count = ws?.log.length ?? 0;
  useEffect(() => {
    // Block body: newer engines return a Promise from scrollIntoView, which
    // React would treat as a cleanup function.
    end.current?.scrollIntoView({ block: "end" });
  }, [count]);
  const status = ws?.status ?? "closed";
  const label = status === "open" ? `Connected${ws?.url ? ` · ${ws.url}` : ""}` : status === "connecting" ? "Connecting…" : "Not connected";
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-1.5 text-xs">
        <span className={cn("size-2 rounded-full", status === "open" ? "bg-ok" : status === "connecting" ? "bg-warn" : "bg-hover")} aria-hidden />
        <span className="selectable min-w-0 truncate" role="status">
          {label}
          {ws?.protocol ? ` · ${ws.protocol}` : ""}
        </span>
        <span className="ml-auto text-muted">{count} message{count === 1 ? "" : "s"}</span>
        <Button className="h-7 text-xs" onClick={() => clearLog(tabKey)} disabled={!count}>
          <Eraser className="size-3" /> Clear
        </Button>
      </div>
      {!count ? (
        <p className="p-3 text-muted">Connect, then send messages from the Message tab. Received and sent messages appear here.</p>
      ) : (
        <ol aria-label="WebSocket messages" className="selectable min-h-0 flex-1 overflow-auto text-xs">
          {ws!.log.map((m, i) => (
            <li key={i} className={cn("flex gap-2 border-b border-line px-3 py-1", m.dir === "error" && "text-danger", m.dir === "info" && "text-muted")}>
              <span className="mt-0.5 shrink-0">{DIR_ICON[m.dir]}</span>
              <span className="w-24 shrink-0 font-mono text-muted">{time(m.at)}</span>
              {m.binary !== undefined ? (
                <span className="text-muted">Binary message ({m.binary.toLocaleString()} bytes)</span>
              ) : (
                <pre className="min-w-0 flex-1 font-mono break-words whitespace-pre-wrap">
                  {m.dir === "in" || m.dir === "out" ? pretty(m.text) : m.text}
                  {m.truncated && <span className="text-muted"> … (truncated in this log)</span>}
                </pre>
              )}
            </li>
          ))}
          <div ref={end} />
        </ol>
      )}
    </div>
  );
}
