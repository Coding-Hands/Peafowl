import { useMemo, useState } from "react";
import { BookmarkPlus, Check, Copy, Download, Loader2, Square } from "lucide-react";
import {
  formatBytes,
  formatDuration,
  formatJson,
  languageFor,
  parseSetCookie,
  statusTone,
  type StatusTone,
} from "../lib/http";
import { ipc, toAppError } from "../lib/ipc";
import type { AppError, AppErrorKind, HttpResponse } from "../lib/types";
import { cn, shortcutLabel } from "../lib/utils";
import { selectTrusted, useApp } from "../store/app";
import { useEditors, type Editor } from "../store/editors";
import { CodeEditor } from "./CodeEditor";
import { ConsoleList, TestCount, TestList, allLogs, allTests } from "./ScriptResults";
import { TrustBanner } from "./ScriptsEditor";
import { EventList, LiveStream, WsPanel } from "./StreamViews";
import { Button, Kbd } from "./ui";

type Section = "body" | "events" | "headers" | "cookies" | "tests" | "console";

export function ResponseViewer({ tabKey, editor }: { tabKey: string; editor: Editor }) {
  const cancel = useEditors((s) => s.cancel);
  // The last send skipped scripts, and the workspace still isn't trusted.
  const skipped = useApp((s) => editor.scriptsSkipped && !selectTrusted(s));

  if (editor.draft.protocol === "websocket") return <WsPanel tabKey={tabKey} editor={editor} />;
  if (editor.inflight && editor.stream) return <LiveStream tabKey={tabKey} editor={editor} />;
  if (editor.inflight) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-muted" role="status">
        <Loader2 className="size-5 animate-spin" />
        <p>Sending request…</p>
        <Button onClick={() => cancel(tabKey)}>
          <Square className="size-3.5" />
          Cancel
        </Button>
      </div>
    );
  }
  if (editor.responseError) {
    const logs = allLogs(editor.preScript, null);
    const tests = allTests(editor.preScript, null);
    return (
      <div className="h-full overflow-auto">
        {skipped && <TrustBanner className="m-3 mb-0" />}
        <ErrorView error={editor.responseError} />
        {tests.length > 0 && (
          <section aria-label="Pre-request tests">
            <h4 className="px-3 pb-1 text-xs font-medium text-muted">Tests</h4>
            <TestList tests={tests} />
          </section>
        )}
        {logs.length > 0 && (
          <section aria-label="Pre-request console" className="mt-2">
            <h4 className="px-3 pb-1 text-xs font-medium text-muted">Console</h4>
            <ConsoleList logs={logs} />
          </section>
        )}
      </div>
    );
  }
  if (!editor.response) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-muted">
        <p>Send the request to see the response.</p>
        <p className="text-xs">
          <Kbd>{shortcutLabel("Mod+Enter")}</Kbd> send
        </p>
      </div>
    );
  }
  return <ResponseView response={editor.response} editor={editor} skipped={skipped} />;
}

const ERROR_TITLES: Partial<Record<AppErrorKind, string>> = {
  cancelled: "Request cancelled",
  timeout: "Request timed out",
  connection: "Could not connect",
  tls: "TLS / certificate problem",
  unresolvedVariables: "Unresolved variables",
  invalidInput: "Request is not valid",
  responseTooLarge: "Response too large",
  auth: "Authentication failed",
  script: "Pre-request script failed",
};

function ErrorView({ error }: { error: AppError }) {
  const cancelled = error.kind === "cancelled";
  return (
    <div className="p-4" role={cancelled ? "status" : "alert"}>
      <h3 className={cn("font-semibold", cancelled ? "text-muted" : "text-danger")}>
        {ERROR_TITLES[error.kind] ?? "Request failed"}
      </h3>
      {!cancelled && (
        <p className="selectable mt-1 whitespace-pre-wrap">
          {error.kind === "script" ? error.message.replace(/^Pre-request script failed: /, "") : error.message}
        </p>
      )}
      {error.kind === "script" && <p className="mt-2 text-xs text-muted">The request was not sent.</p>}
      {error.kind === "tls" && (
        <p className="mt-2 text-xs text-muted">
          If you trust this server (for example, a local development server with a self-signed certificate), you can
          turn off certificate checks in the request's Settings tab.
        </p>
      )}
    </div>
  );
}

const TONE_CLASSES: Record<StatusTone, string> = {
  success: "bg-ok/15 text-ok",
  redirect: "bg-info/15 text-info",
  client: "bg-warn/15 text-warn",
  server: "bg-danger/15 text-danger",
  info: "bg-hover text-muted",
};

function ResponseView({ response, editor, skipped }: { response: HttpResponse; editor: Editor; skipped: boolean }) {
  const isStream = response.streamed || (response.contentType ?? "").toLowerCase().startsWith("text/event-stream");
  const [section, setSection] = useState<Section>(isStream ? "events" : "body");
  const tests = allTests(editor.preScript, editor.postScript);
  const logs = allLogs(editor.preScript, editor.postScript);
  const postError = editor.postScript?.error ?? null;
  const cookies = useMemo(
    () =>
      response.headers
        .filter((h) => h.name.toLowerCase() === "set-cookie")
        .map((h) => parseSetCookie(h.value))
        .filter((c) => c !== null),
    [response],
  );
  const sections: { id: Section; label: string; count?: number }[] = [
    ...(isStream ? [{ id: "events" as const, label: "Events" }] : []),
    { id: "body", label: "Body" },
    { id: "headers", label: "Headers", count: response.headers.length },
    { id: "cookies", label: "Cookies", count: cookies.length },
    ...(tests.length || editor.postScript ? [{ id: "tests" as const, label: "Tests" }] : []),
    ...(logs.length ? [{ id: "console" as const, label: "Console", count: logs.length }] : []),
  ];

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-3 py-1.5 text-xs">
        <span
          className={cn("rounded px-1.5 py-0.5 font-mono font-semibold", TONE_CLASSES[statusTone(response.status)])}
          aria-label={`Status ${response.status} ${response.statusText}`}
        >
          {response.status} {response.statusText}
        </span>
        <span title={`Time to first byte: ${formatDuration(response.timing.ttfbMs)}`}>
          <span className="text-muted">Time</span> {formatDuration(response.timing.totalMs)}
        </span>
        <span title={`${response.size.toLocaleString()} bytes (after decompression)`}>
          <span className="text-muted">Size</span> {formatBytes(response.size)}
        </span>
        <span className="text-muted">{response.httpVersion}</span>
        {response.streamed && <span className="text-muted">Event stream (stopped or ended)</span>}
        {response.redirected && (
          <span className="selectable min-w-0 truncate text-muted" title={response.url}>
            Redirected to {response.url}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          {editor.filePath && <SaveAsExample path={editor.filePath} />}
          <BodyActions response={response} />
        </div>
      </div>
      <div role="tablist" aria-label="Response sections" className="flex shrink-0 gap-1 border-b border-line px-3">
        {sections.map((s) => (
          <button
            key={s.id}
            type="button"
            role="tab"
            aria-selected={section === s.id}
            onClick={() => setSection(s.id)}
            className={cn(
              "-mb-px flex items-center gap-1.5 border-b-2 px-2 py-1.5",
              section === s.id ? "border-accent text-fg" : "border-transparent text-muted hover:text-fg",
            )}
          >
            {s.label}
            {s.count !== undefined && <span className="text-[10px] text-muted">{s.count}</span>}
            {s.id === "tests" && <TestCount tests={tests} />}
          </button>
        ))}
      </div>
      {skipped && <TrustBanner className="mx-3 mt-2 shrink-0" />}
      {postError && (
        <p role="alert" className="selectable mx-3 mt-2 shrink-0 rounded-md border border-danger/40 bg-danger/10 p-2 text-xs">
          <span className="font-medium text-danger">Post-response script error:</span> {postError}
        </p>
      )}
      <div role="tabpanel" className="min-h-0 flex-1 overflow-auto">
        {section === "body" && <BodyView response={response} />}
        {section === "events" && <EventList text={response.body.kind === "text" ? response.body.text : ""} />}
        {section === "tests" && <TestList tests={tests} empty="The post-response script ran no tests." />}
        {section === "console" && <ConsoleList logs={logs} />}
        {section === "headers" && (
          <NameValueTable label="Response headers" rows={response.headers.map((h) => [h.name, h.value])} />
        )}
        {section === "cookies" &&
          (cookies.length === 0 ? (
            <p className="p-3 text-muted">The response set no cookies.</p>
          ) : (
            <table className="selectable w-full text-left text-xs" aria-label="Cookies">
              <thead className="text-muted">
                <tr>
                  {["Name", "Value", "Domain", "Path", "Expires / Max-Age", "Flags"].map((h) => (
                    <th key={h} className="px-3 py-1.5 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="font-mono">
                {cookies.map((c, i) => (
                  <tr key={i} className="border-t border-line align-top">
                    <td className="px-3 py-1">{c.name}</td>
                    <td className="px-3 py-1 break-all">{c.value}</td>
                    <td className="px-3 py-1">{c.domain ?? "—"}</td>
                    <td className="px-3 py-1">{c.path ?? "—"}</td>
                    <td className="px-3 py-1">{c.maxAge ? `Max-Age ${c.maxAge}` : (c.expires ?? "Session")}</td>
                    <td className="px-3 py-1">
                      {[c.secure && "Secure", c.httpOnly && "HttpOnly", c.sameSite && `SameSite=${c.sameSite}`]
                        .filter(Boolean)
                        .join(", ") || "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}
      </div>
    </div>
  );
}

/** Saves the request and this response as a new example of the request. */
function SaveAsExample({ path }: { path: string }) {
  const save = useApp((s) => s.saveResponseAsExample);
  return (
    <button
      type="button"
      onClick={() => void save(path)}
      title="Save the request and this response as an example of the request"
      className="flex items-center gap-1 rounded px-1.5 py-0.5 text-muted hover:bg-hover hover:text-fg"
    >
      <BookmarkPlus className="size-3.5" />
      Save as example
    </button>
  );
}

function BodyActions({ response }: { response: HttpResponse }) {
  const showError = useApp((s) => s.showError);
  const [copied, setCopied] = useState(false);
  const text = response.body.kind === "text" ? response.body.text : null;

  return (
    <>
      {text !== null && (
        <button
          type="button"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(text);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            } catch (err) {
              showError(toAppError(err));
            }
          }}
          className="flex items-center gap-1 rounded px-1.5 py-0.5 text-muted hover:bg-hover hover:text-fg"
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          {copied ? "Copied" : "Copy"}
        </button>
      )}
      {response.body.kind !== "empty" && (
        <button
          type="button"
          onClick={async () => {
            try {
              await ipc.saveResponseBody(response.responseId);
            } catch (err) {
              showError(toAppError(err));
            }
          }}
          className="flex items-center gap-1 rounded px-1.5 py-0.5 text-muted hover:bg-hover hover:text-fg"
        >
          <Download className="size-3.5" />
          Save
        </button>
      )}
    </>
  );
}

function BodyView({ response }: { response: HttpResponse }) {
  const [raw, setRaw] = useState(false);
  const body = response.body;
  const text = body.kind === "text" ? body.text : "";
  const language = languageFor(response.contentType, text);
  const pretty = useMemo(() => (language === "json" ? formatJson(text) : null), [language, text]);

  if (body.kind === "empty") return <p className="p-3 text-muted">The response has no body.</p>;
  if (body.kind === "binary" || body.kind === "tooLarge") {
    return (
      <div className="p-3 text-muted">
        <p>
          {body.kind === "binary" ? "Binary response" : "The response is too large to display"} (
          {response.contentType ?? "unknown type"}, {formatBytes(response.size)}).
        </p>
        <p className="mt-1">Use Save to write it to a file.</p>
      </div>
    );
  }

  const shown = !raw && pretty !== null ? pretty : text;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 gap-1 px-3 py-1 text-xs" role="radiogroup" aria-label="Body view">
        {[
          { id: false, label: "Pretty" },
          { id: true, label: "Raw" },
        ].map((o) => (
          <button
            key={o.label}
            type="button"
            role="radio"
            aria-checked={raw === o.id}
            onClick={() => setRaw(o.id)}
            className={cn("rounded px-1.5 py-0.5", raw === o.id ? "bg-hover text-fg" : "text-muted hover:text-fg")}
          >
            {o.label}
          </button>
        ))}
        <span className="ml-auto text-muted">{language.toUpperCase()}</span>
      </div>
      <div className="min-h-0 flex-1 border-t border-line">
        <CodeEditor ariaLabel="Response body" readOnly value={shown} language={raw ? "text" : language} />
      </div>
    </div>
  );
}

function NameValueTable({ rows, label }: { rows: [string, string][]; label: string }) {
  if (!rows.length) return <p className="p-3 text-muted">None.</p>;
  return (
    <table className="selectable w-full table-fixed text-left text-xs" aria-label={label}>
      <tbody className="font-mono">
        {rows.map(([name, value], i) => (
          <tr key={i} className="border-b border-line align-top">
            <td className="w-1/3 px-3 py-1 break-all text-muted">{name}</td>
            <td className="px-3 py-1 break-all">{value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
