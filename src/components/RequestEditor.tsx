import { useMemo, useState } from "react";
import { Code2, FileUp, Loader2, Plug, Save, Send, Square, TriangleExclamationPoint, Unplug, X } from "lucide-react";
import {
  DEFAULT_TIMEOUT_MS,
  changeBodyType,
  defaultContentType,
  formatJson,
  hasHeader,
  isEnabled,
  joinUrl,
  previewResolve,
  requestScopeVariables,
  splitUrl,
  variablesIn,
} from "../lib/http";
import { headerNameSuggestions, headerValueSuggestions } from "../lib/headers";
import { pickFile } from "../lib/ipc";
import { looksLikeCurl, parseCurl } from "../interop/curl";
import type { Body, BodyType, RequestDoc, RequestExample, RequestSettings } from "../lib/types";
import { cn, shortcutLabel } from "../lib/utils";
import { selectedEnvironment, useApp } from "../store/app";
import { isDirty, useEditors, type Editor } from "../store/editors";
import { CodeEditor } from "./CodeEditor";
import { AuthEditor } from "./AuthEditor";
import { AUTH_LABELS } from "../lib/auth";
import { KeyValueTable } from "./KeyValueTable";
import { MethodPicker } from "./MethodPicker";
import { ScriptsSection } from "./ScriptsEditor";
import { VariablesTable, variableProblems } from "./VariablesTable";
import { Button, IconButton } from "./ui";
import { VarInput, VariableScopeProvider, type VariableScope } from "./VarInput";

type Section = "params" | "headers" | "auth" | "body" | "vars" | "scripts" | "docs" | "settings";

export function RequestEditor({ tabKey, editor }: { tabKey: string; editor: Editor }) {
  const update = useEditors((s) => s.update);
  const [section, setSection] = useState<Section>("params");
  const draft = editor.draft;
  const set = (recipe: (d: RequestDoc) => RequestDoc) => update(tabKey, recipe);

  const params = splitUrl(draft.url).params;
  const enabledHeaders = draft.headers.filter((h) => h.enabled !== false && h.key).length;
  const settingsChanged = Object.keys(draft.settings).length > 0;
  const ws = draft.protocol === "websocket";
  const inherited = editor.inspection?.inheritedHeaders.length ?? 0;
  const environment = useApp((s) => selectedEnvironment(s));
  const inspected = editor.inspection?.variables;
  const scope = useMemo<VariableScope>(
    () => ({
      variables: inspected ? requestScopeVariables(inspected, draft.variables) : null,
      tabKey,
      environment,
    }),
    [inspected, draft.variables, tabKey, environment],
  );
  const sections: { id: Section; label: string; badge?: string }[] = [
    { id: "params", label: "Params", badge: params.length ? String(params.length) : undefined },
    {
      id: "headers",
      label: "Headers",
      badge: enabledHeaders || inherited ? `${enabledHeaders}${inherited ? ` + ${inherited}` : ""}` : undefined,
    },
    {
      id: "auth",
      label: "Auth",
      badge:
        draft.auth.type === "inherit"
          ? editor.inspection?.auth.effective.auth.type && editor.inspection.auth.effective.auth.type !== "none"
            ? "inherited"
            : undefined
          : draft.auth.type === "none"
            ? undefined
            : AUTH_LABELS[draft.auth.type],
    },
    ws
      ? { id: "body", label: "Message" }
      : { id: "body", label: "Body", badge: draft.body.type === "none" ? undefined : BODY_LABELS[draft.body.type] },
    { id: "vars", label: "Vars", badge: draft.variables.length ? String(draft.variables.length) : undefined },
    ...(ws ? [] : [{
      id: "scripts" as const,
      label: "Scripts",
      badge: [draft.scripts.preRequest, draft.scripts.postResponse].filter((c) => c.trim()).length
        ? String([draft.scripts.preRequest, draft.scripts.postResponse].filter((c) => c.trim()).length)
        : undefined,
    }]),
    { id: "docs", label: "Docs", badge: draft.description.trim() ? "•" : undefined },
    { id: "settings", label: "Settings", badge: settingsChanged ? "•" : undefined },
  ];

  return (
    <VariableScopeProvider value={scope}>
    <div className="flex h-full min-h-0 flex-col">
      <RequestBar tabKey={tabKey} editor={editor} />
      <ResolvedUrl editor={editor} />
      <Notices editor={editor} />
      <div role="tablist" aria-label="Request sections" className="flex shrink-0 gap-1 border-b border-line px-3">
        {sections.map((s) => (
          <button
            key={s.id}
            type="button"
            role="tab"
            aria-selected={section === s.id}
            onClick={() => setSection(s.id)}
            className={cn(
              "-mb-px flex items-center gap-1.5 border-b-2 px-2 py-2",
              section === s.id ? "border-accent text-fg" : "border-transparent text-muted hover:text-fg",
            )}
          >
            {s.label}
            {s.badge && <span className="rounded bg-hover px-1 text-[10px] text-muted">{s.badge}</span>}
          </button>
        ))}
      </div>
      <div role="tabpanel" className="min-h-0 flex-1 overflow-auto">
        {section === "params" && (
          <div className="p-3">
            <KeyValueTable
              label="Query parameters"
              rows={params}
              allowDisable={false}
              onChange={(rows) => set((d) => ({ ...d, url: joinUrl({ ...splitUrl(d.url), params: rows }) }))}
            />
            <p className="mt-2 text-xs text-muted">
              Parameters are part of the URL and are written exactly as shown (encode special characters yourself).
            </p>
          </div>
        )}
        {section === "headers" && (
          <div className="p-3">
            <KeyValueTable
              label="Headers"
              rows={draft.headers}
              keyPlaceholder="Header"
              keySuggestions={headerNameSuggestions()}
              valueSuggestions={headerValueSuggestions}
              onChange={(headers) => set((d) => ({ ...d, headers }))}
            />
            <InheritedHeaders editor={editor} />
            <AuthHeaderNote editor={editor} />
            <AutoHeaders doc={draft} />
          </div>
        )}
        {section === "body" &&
          (ws ? (
            <MessageEditor tabKey={tabKey} editor={editor} onChange={(body) => set((d) => ({ ...d, body }))} />
          ) : (
            <BodyEditor body={draft.body} examples={draft.examples} onChange={(body) => set((d) => ({ ...d, body }))} />
          ))}
        {section === "auth" && (
          <div className="p-3">
            <AuthEditor auth={draft.auth} onChange={(auth) => set((d) => ({ ...d, auth }))} owner="request" request={{ tabKey, editor }} />
          </div>
        )}
        {section === "vars" && <VarsSection editor={editor} onChange={(variables) => set((d) => ({ ...d, variables }))} />}
        {section === "scripts" && <ScriptsSection scripts={draft.scripts} onChange={(scripts) => set((d) => ({ ...d, scripts }))} />}
        {section === "docs" && (
          <div className="flex h-full flex-col gap-1.5 p-3">
            <label htmlFor={`desc-${tabKey}`} className="font-medium">
              Description
            </label>
            <textarea
              id={`desc-${tabKey}`}
              value={draft.description}
              placeholder="What this request does, required setup, expected responses…"
              onChange={(e) => set((d) => ({ ...d, description: e.target.value }))}
              className="selectable min-h-32 flex-1 rounded-md border border-line bg-surface p-2 outline-none focus:border-accent"
            />
            <p className="text-xs text-muted">Saved in the request file and shared through Git.</p>
          </div>
        )}
        {section === "settings" && (
          <SettingsEditor settings={draft.settings} onChange={(settings) => set((d) => ({ ...d, settings }))} />
        )}
      </div>
    </div>
    </VariableScopeProvider>
  );
}

const BODY_LABELS: Record<BodyType, string> = {
  none: "None",
  json: "JSON",
  xml: "XML",
  text: "Text",
  graphql: "GraphQL",
  formUrlEncoded: "Form",
  multipart: "Multipart",
  binary: "Binary",
};

function RequestBar({ tabKey, editor }: { tabKey: string; editor: Editor }) {
  const update = useEditors((s) => s.update);
  const send = useApp((s) => s.sendTab);
  const cancel = useEditors((s) => s.cancel);
  const saveActive = useApp((s) => s.saveActive);
  const setSnippetOpen = useApp((s) => s.setSnippetOpen);
  const applyImported = useEditors((s) => s.applyImported);
  const disconnect = useEditors((s) => s.disconnect);
  const ws = protocolOf(editor) === "websocket";
  const wsStatus = editor.ws?.status ?? "closed";
  const showError = useApp((s) => s.showError);
  const { draft } = editor;
  const sending = editor.inflight !== null;
  const dirty = isDirty(editor);

  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-line bg-surface px-3 py-2">
      <select
        aria-label="Protocol"
        value={draft.protocol}
        onChange={(e) => {
          const protocol = e.target.value as RequestDoc["protocol"];
          update(tabKey, (d) => ({
            ...d,
            protocol,
            // Messages are text or JSON.
            body: protocol === "websocket" && !(d.body.type === "json" || d.body.type === "text") ? { type: "text", text: "" } : d.body,
          }));
        }}
        className="h-8 rounded-md border border-line bg-app px-1.5 text-xs outline-none focus:border-accent"
      >
        <option value="http">HTTP</option>
        <option value="websocket">WebSocket</option>
      </select>
      {!ws && <MethodPicker value={draft.method} onChange={(method) => update(tabKey, (d) => ({ ...d, method }))} />}
      <VarInput
        value={draft.url}
        containerClassName="min-w-0 flex-1"
        aria-label="URL"
        placeholder={ws ? "wss://example.com/socket" : "https://api.example.com/resource"}
        spellCheck={false}
        onChange={(e) => update(tabKey, (d) => ({ ...d, url: e.target.value }))}
        onPaste={(e) => {
          // Pasting a cURL command fills in the whole request.
          const text = e.clipboardData.getData("text");
          if (!looksLikeCurl(text)) return;
          e.preventDefault();
          try {
            const { request, notes } = parseCurl(text);
            applyImported(tabKey, request, notes);
          } catch (err) {
            showError({ kind: "invalidInput", message: err instanceof Error ? err.message : String(err) });
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            send(tabKey);
          }
        }}
        className="h-8 rounded-md border border-line bg-app px-2.5 font-mono text-[12.5px] outline-none focus:border-accent"
      />
      {ws ? (
        wsStatus === "closed" ? (
          <Button variant="primary" onClick={() => send(tabKey)} title={`Connect (${shortcutLabel("Mod+Enter")})`}>
            <Plug className="size-3.5" />
            Connect
          </Button>
        ) : (
          <Button onClick={() => disconnect(tabKey)} disabled={wsStatus === "connecting"} title="Close the connection">
            {wsStatus === "connecting" ? <Loader2 className="size-3.5 animate-spin" /> : <Unplug className="size-3.5" />}
            {wsStatus === "connecting" ? "Connecting…" : "Disconnect"}
          </Button>
        )
      ) : sending ? (
        <Button onClick={() => cancel(tabKey)} title={editor.stream ? "Stop the event stream" : "Cancel request"}>
          <Square className="size-3.5" />
          {editor.stream ? "Stop" : "Cancel"}
        </Button>
      ) : (
        <Button variant="primary" onClick={() => send(tabKey)} title={`Send (${shortcutLabel("Mod+Enter")})`}>
          <Send className="size-3.5" />
          Send
        </Button>
      )}
      {editor.filePath && (
        <Button
          onClick={saveActive}
          disabled={!dirty || editor.saving}
          title={`Save to ${editor.filePath} (${shortcutLabel("Mod+S")})`}
        >
          {editor.saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
          {dirty ? "Save" : "Saved"}
        </Button>
      )}
      {!ws && (
        <IconButton label="Generate code" onClick={() => setSnippetOpen(true)} className="size-8">
          <Code2 className="size-4" />
        </IconButton>
      )}
    </div>
  );
}

function protocolOf(editor: Editor) {
  return editor.draft.protocol ?? "http";
}

/** Names used in the request that no scope defines. */
function unresolvedIn(editor: Editor): string[] {
  const known = new Set((editor.inspection?.variables ?? []).map((v) => v.name));
  for (const v of editor.draft.variables) if (isEnabled(v) && v.name.trim()) known.add(v.name.trim());
  return variablesIn(editor.draft).filter((name) => !known.has(name));
}

function Notices({ editor }: { editor: Editor }) {
  const envName = useApp((s) => selectedEnvironment(s)?.name ?? null);
  const messages: { text: string; tone: "muted" | "warn" | "danger" }[] = [];
  const unresolved = editor.inspection ? unresolvedIn(editor) : [];
  if (unresolved.length) {
    messages.push({
      tone: "warn",
      text: `Not defined${envName ? "" : " (no environment selected)"}: ${unresolved
        .map((v) => `{{${v}}}`)
        .join(", ")}. Define them in an environment, the workspace, a collection or folder, or the Vars tab.`,
    });
  }
  const problem = variableProblems(editor.draft.variables.map((v) => v.name));
  if (problem) messages.push({ tone: "danger", text: `Vars: ${problem}` });
  if (!editor.filePath) messages.push({ tone: "muted", text: "Scratch request: it is not saved to the workspace." });
  if (editor.importNotes) {
    messages.push({
      tone: editor.importNotes.length ? "warn" : "muted",
      text: `Filled in from a cURL command.${editor.importNotes.length ? ` ${editor.importNotes.join(" ")}` : ""}`,
    });
  }
  if (editor.saveError) messages.push({ tone: "danger", text: `Could not save: ${editor.saveError.message}` });
  if (!messages.length) return null;
  return (
    <div className="shrink-0 space-y-0.5 border-b border-line bg-surface px-3 py-1.5 text-xs">
      {messages.map((m) => (
        <p
          key={m.text}
          className={cn(
            "flex items-start gap-1.5",
            m.tone === "danger" ? "text-danger" : m.tone === "warn" ? "text-warn" : "text-muted",
          )}
        >
          <TriangleExclamationPoint className="mt-px size-3.5 shrink-0" />
          <span className="selectable">{m.text}</span>
        </p>
      ))}
    </div>
  );
}

/** The URL with variables substituted (secrets masked), when it uses any. */
function ResolvedUrl({ editor }: { editor: Editor }) {
  const url = editor.draft.url;
  if (!editor.inspection || !url.includes("{{")) return null;
  const { text, unresolved } = previewResolve(url, requestScopeVariables(editor.inspection.variables, editor.draft.variables));
  if (text === url) return null;
  return (
    <p
      className="selectable shrink-0 truncate border-b border-line bg-surface px-3 pb-1.5 font-mono text-[11.5px] text-muted"
      title={text}
      aria-label="Resolved URL"
    >
      → {text}
      {unresolved.length > 0 && <span className="text-warn"> (unresolved: {unresolved.join(", ")})</span>}
    </p>
  );
}

/** Notes the header or query parameter the request's auth will add. */
function AuthHeaderNote({ editor }: { editor: Editor }) {
  const eff = editor.inspection?.auth.effective;
  if (!eff || eff.auth.type === "none" || eff.auth.type === "inherit") return null;
  const header =
    eff.auth.type === "apiKey" ? (eff.auth.in === "header" ? eff.auth.key || "(API key header)" : null) : "Authorization";
  const overridden = header !== null && editor.draft.headers.some((h) => isEnabled(h) && h.key.trim().toLowerCase() === header.toLowerCase());
  return (
    <p className={cn("mt-3 text-xs text-muted", overridden && "line-through")}>
      {header ? <code className="font-mono">{header}</code> : "A query parameter"} is added by {AUTH_LABELS[eff.auth.type]} auth
      {eff.source === "Request" ? "" : ` from ${eff.source}`}
      {overridden ? " (replaced by your header above)" : ""}.
    </p>
  );
}

function InheritedHeaders({ editor }: { editor: Editor }) {
  const headers = editor.inspection?.inheritedHeaders ?? [];
  if (!headers.length) return null;
  const overridden = (key: string) =>
    editor.draft.headers.some((h) => isEnabled(h) && h.key.trim().toLowerCase() === key.toLowerCase());
  return (
    <div className="mt-4">
      <h3 className="text-xs font-semibold text-muted">Inherited</h3>
      <table className="mt-1 w-full table-fixed text-left text-xs" aria-label="Inherited headers">
        <tbody className="font-mono">
          {headers.map((h) => (
            <tr key={h.key} className={cn("border-t border-line", overridden(h.key) && "line-through opacity-50")}>
              <td className="w-[38%] truncate px-1.5 py-1">{h.key}</td>
              <td className="truncate px-1.5 py-1">{h.value}</td>
              <td
                className="w-40 truncate px-1.5 py-1 font-sans text-muted"
                title={overridden(h.key) ? "Replaced by this request's header" : undefined}
              >
                {h.source}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function VarsSection({
  editor,
  onChange,
}: {
  editor: Editor;
  onChange: (variables: RequestDoc["variables"]) => void;
}) {
  const inScope = editor.inspection?.variables ?? [];
  const clearRuntime = useApp((s) => s.clearRuntimeVariables);
  const hasRuntime = inScope.some((v) => v.source.startsWith("Runtime"));
  return (
    <div className="flex flex-col gap-5 p-3">
      <section>
        <h3 className="mb-1 font-medium">Request variables</h3>
        <p className="mb-2 text-xs text-muted">
          Override every level except variables set by scripts, which apply on top for this session.
        </p>
        <VariablesTable label="Request variables" variables={editor.draft.variables} onChange={onChange} />
      </section>
      <section>
        <div className="mb-1 flex items-center">
          <h3 className="font-medium">In scope</h3>
          {hasRuntime && (
            <Button className="ml-auto h-6 text-xs" onClick={() => void clearRuntime()}>
              Clear runtime variables
            </Button>
          )}
        </div>
        {inScope.length === 0 ? (
          <p className="text-xs text-muted">No variables are defined for this request yet.</p>
        ) : (
          <table className="w-full table-fixed text-left text-xs" aria-label="Variables in scope">
            <thead className="text-muted">
              <tr>
                <th className="w-[30%] px-1.5 py-1 font-medium">Variable</th>
                <th className="px-1.5 py-1 font-medium">Value</th>
                <th className="w-44 px-1.5 py-1 font-medium">From</th>
              </tr>
            </thead>
            <tbody className="font-mono">
              {inScope.map((v) => (
                <tr key={v.name} className="border-t border-line">
                  <td className="truncate px-1.5 py-1">{v.name}</td>
                  <td className="selectable truncate px-1.5 py-1" title={v.secret ? "Secret value" : v.value}>
                    {v.value}
                  </td>
                  <td className="truncate px-1.5 py-1 font-sans text-muted">{v.source}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function AutoHeaders({ doc }: { doc: RequestDoc }) {
  const ct = defaultContentType(doc.body);
  const auto: string[] = [];
  if (!hasHeader(doc.headers, "user-agent")) auto.push("User-Agent: Peafowl/<version>");
  if (ct && (doc.body.type === "multipart" || !hasHeader(doc.headers, "content-type"))) auto.push(`Content-Type: ${ct}`);
  if (!auto.length) return null;
  return (
    <div className="mt-3 text-xs text-muted">
      <p>Added automatically unless you set them:</p>
      <ul className="mt-1 font-mono">
        {auto.map((h) => (
          <li key={h}>{h}</li>
        ))}
      </ul>
      {doc.body.type === "multipart" && hasHeader(doc.headers, "content-type") && (
        <p className="mt-1 text-warn">Your Content-Type header is ignored for multipart bodies (the boundary is generated).</p>
      )}
    </div>
  );
}

export function BodyEditor({
  body,
  examples,
  onChange,
}: {
  body: Body;
  examples: RequestExample[];
  onChange: (body: Body) => void;
}) {
  const types = Object.keys(BODY_LABELS) as BodyType[];
  return (
    <div className="flex h-full min-h-0 flex-col">
      {examples.length > 0 && <ExamplePicker examples={examples} onLoad={onChange} />}
      <div role="radiogroup" aria-label="Body type" className="flex shrink-0 flex-wrap gap-1 px-3 pt-2.5 pb-2">
        {types.map((type) => (
          <button
            key={type}
            type="button"
            role="radio"
            aria-checked={body.type === type}
            onClick={() => onChange(changeBodyType(body, type))}
            className={cn(
              "rounded-md border px-2 py-0.5 text-xs",
              body.type === type ? "border-accent bg-accent/10 text-fg" : "border-line text-muted hover:bg-hover",
            )}
          >
            {type === "formUrlEncoded" ? "Form URL-encoded" : BODY_LABELS[type]}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1">
        {body.type === "none" && <p className="px-3 text-muted">This request has no body.</p>}
        {(body.type === "json" || body.type === "xml" || body.type === "text") && (
          <TextBody body={body} onChange={onChange} />
        )}
        {body.type === "graphql" && <GraphqlBody body={body} onChange={onChange} />}
        {body.type === "formUrlEncoded" && (
          <div className="px-3">
            <KeyValueTable label="Form fields" rows={body.fields} onChange={(fields) => onChange({ ...body, fields })} />
          </div>
        )}
        {body.type === "multipart" && (
          <div className="px-3">
            <KeyValueTable
              label="Multipart fields"
              withFiles
              rows={body.fields}
              onChange={(fields) => onChange({ ...body, fields })}
            />
          </div>
        )}
        {body.type === "binary" && (
          <div className="flex items-center gap-2 px-3">
            <Button
              onClick={async () => {
                const file = await pickFile("Choose the request body file");
                if (file) onChange({ type: "binary", file });
              }}
            >
              <FileUp className="size-3.5" />
              {body.file ? "Change file" : "Choose file"}
            </Button>
            {body.file && (
              <>
                <span className="selectable min-w-0 truncate font-mono text-xs">{body.file}</span>
                <IconButton label="Clear file" onClick={() => onChange({ type: "binary", file: null })}>
                  <X className="size-3.5" />
                </IconButton>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** Loads one of the request's named examples (e.g. from OpenAPI) as the body. */
function ExamplePicker({ examples, onLoad }: { examples: RequestExample[]; onLoad: (body: Body) => void }) {
  const [selected, setSelected] = useState(0);
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2 text-xs">
      <label className="flex items-center gap-1.5">
        <span className="text-muted">Example</span>
        <select
          value={selected}
          onChange={(e) => setSelected(Number(e.target.value))}
          aria-label="Body example"
          className="h-7 max-w-72 rounded-md border border-line bg-surface px-1.5"
        >
          {examples.map((ex, i) => (
            <option key={i} value={i}>
              {ex.summary ? `${ex.name}: ${ex.summary}` : ex.name}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        onClick={() => onLoad(examples[selected].body)}
        className="rounded border border-line px-2 py-0.5 hover:bg-hover"
      >
        Use as body
      </button>
    </div>
  );
}

/** GraphQL query and variables, sent as JSON { query, variables }. */
function GraphqlBody({ body, onChange }: { body: Extract<Body, { type: "graphql" }>; onChange: (body: Body) => void }) {
  let varsStatus: { ok: boolean; message: string } | null = null;
  if (body.variables.trim()) {
    try {
      JSON.parse(body.variables.replace(/\{\{\s*[^}]+?\s*\}\}/g, "0"));
      varsStatus = { ok: true, message: "Valid JSON" };
    } catch (e) {
      varsStatus = { ok: false, message: e instanceof Error ? e.message : "Invalid JSON" };
    }
  }
  return (
    <div className="flex h-full min-h-0 flex-col gap-1">
      <p className="shrink-0 px-3 text-xs text-muted">Sent as a JSON POST body: {"{ \"query\": …, \"variables\": … }"}.</p>
      <div className="flex min-h-0 flex-[3] flex-col border-t border-line">
        <span className="shrink-0 px-3 pt-1 text-xs font-medium text-muted">Query</span>
        <div className="min-h-0 flex-1">
          <CodeEditor
            ariaLabel="GraphQL query"
            value={body.query}
            placeholder={"query GetUser($id: ID!) {\n  user(id: $id) { name }\n}"}
            onChange={(query) => onChange({ ...body, query })}
          />
        </div>
      </div>
      <div className="flex min-h-0 flex-[2] flex-col border-t border-line">
        <span className="flex shrink-0 items-center gap-2 px-3 pt-1 text-xs">
          <span className="font-medium text-muted">Variables (JSON)</span>
          {varsStatus && <span className={varsStatus.ok ? "text-ok" : "text-danger"}>{varsStatus.message}</span>}
        </span>
        <div className="min-h-0 flex-1">
          <CodeEditor
            ariaLabel="GraphQL variables"
            language="json"
            value={body.variables}
            placeholder={'{ "id": "{{userId}}" }'}
            onChange={(variables) => onChange({ ...body, variables })}
          />
        </div>
      </div>
    </div>
  );
}

/** The message a WebSocket request sends (text or JSON). */
function MessageEditor({ tabKey, editor, onChange }: { tabKey: string; editor: Editor; onChange: (body: Body) => void }) {
  const send = useEditors((s) => s.sendMessage);
  const body = editor.draft.body;
  const text = "text" in body ? body.text : "";
  const type = body.type === "json" ? "json" : "text";
  const open = editor.ws?.status === "open";
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 px-3 pt-2.5 pb-2">
        <div role="radiogroup" aria-label="Message type" className="flex gap-1">
          {(["text", "json"] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="radio"
              aria-checked={type === t}
              onClick={() => onChange({ type: t, text })}
              className={cn("rounded-md border px-2 py-0.5 text-xs", type === t ? "border-accent bg-accent/10 text-fg" : "border-line text-muted hover:bg-hover")}
            >
              {t === "json" ? "JSON" : "Text"}
            </button>
          ))}
        </div>
        <span className="text-xs text-muted">{"{{variables}}"} are substituted when sent. Saved with the request.</span>
        <Button className="ml-auto h-7 text-xs" variant="primary" disabled={!open} onClick={() => void send(tabKey)} title={`Send message (${shortcutLabel("Mod+Enter")})`}>
          <Send className="size-3.5" /> Send message
        </Button>
      </div>
      <div className="min-h-0 flex-1 border-t border-line">
        <CodeEditor ariaLabel="WebSocket message" language={type} value={text} onChange={(t) => onChange({ type, text: t })} placeholder='{"type": "subscribe", "channel": "orders"}' />
      </div>
    </div>
  );
}

export function TextBody({
  body,
  onChange,
}: {
  body: Extract<Body, { type: "json" | "xml" | "text" }>;
  onChange: (body: Body) => void;
}) {
  let status: { ok: boolean; message: string } | null = null;
  if (body.type === "json" && body.text.trim()) {
    try {
      JSON.parse(body.text);
      status = { ok: true, message: "Valid JSON" };
    } catch (e) {
      status = { ok: false, message: e instanceof Error ? e.message : "Invalid JSON" };
    }
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      {body.type === "json" && (
        <div className="flex shrink-0 items-center gap-2 px-3 pb-1.5 text-xs">
          <button
            type="button"
            disabled={!status?.ok}
            onClick={() => {
              const pretty = formatJson(body.text);
              if (pretty !== null) onChange({ ...body, text: pretty });
            }}
            className="rounded border border-line px-2 py-0.5 hover:bg-hover disabled:opacity-50"
          >
            Format
          </button>
          {status && (
            <span className={cn("truncate", status.ok ? "text-ok" : "text-danger")} title={status.message}>
              {status.message}
            </span>
          )}
        </div>
      )}
      <div className="min-h-0 flex-1 border-t border-line">
        <CodeEditor
          ariaLabel={`${BODY_LABELS[body.type]} body`}
          language={body.type === "text" ? "text" : body.type}
          value={body.text}
          placeholder={body.type === "json" ? '{ "key": "value" }' : undefined}
          onChange={(text) => onChange({ ...body, text })}
        />
      </div>
    </div>
  );
}

function SettingsEditor({
  settings,
  onChange,
}: {
  settings: RequestSettings;
  onChange: (settings: RequestSettings) => void;
}) {
  /** Writes a setting, dropping it when it equals the default. */
  const setField = <K extends keyof RequestSettings>(key: K, value: RequestSettings[K] | undefined) => {
    const next = { ...settings };
    if (value === undefined) delete next[key];
    else next[key] = value;
    onChange(next);
  };
  const [timeoutText, setTimeoutText] = useState(settings.timeoutMs?.toString() ?? "");
  const timeoutValid = timeoutText === "" || /^\d+$/.test(timeoutText);

  return (
    <div className="flex max-w-xl flex-col gap-4 p-3">
      <label className="flex flex-col gap-1">
        <span className="font-medium">Timeout (ms)</span>
        <input
          inputMode="numeric"
          value={timeoutText}
          placeholder={`${DEFAULT_TIMEOUT_MS} (default)`}
          onChange={(e) => {
            const text = e.target.value.trim();
            setTimeoutText(text);
            if (text === "") setField("timeoutMs", undefined);
            else if (/^\d+$/.test(text)) setField("timeoutMs", Number(text));
          }}
          className={cn(
            "h-8 w-48 rounded-md border bg-surface px-2 font-mono text-xs outline-none focus:border-accent",
            timeoutValid ? "border-line" : "border-danger",
          )}
        />
        <span className="text-xs text-muted">
          Covers connecting, sending and receiving the whole response. 0 means no timeout.
        </span>
      </label>
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          checked={settings.followRedirects !== false}
          onChange={(e) => setField("followRedirects", e.target.checked ? undefined : false)}
          className="mt-0.5 accent-[var(--accent)]"
        />
        <span>
          <span className="font-medium">Follow redirects</span>
          <span className="block text-xs text-muted">Up to 10 redirects are followed automatically.</span>
        </span>
      </label>
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          checked={settings.verifyTls !== false}
          onChange={(e) => setField("verifyTls", e.target.checked ? undefined : false)}
          className="mt-0.5 accent-[var(--accent)]"
        />
        <span>
          <span className="font-medium">Verify TLS certificates</span>
          <span className="block text-xs text-muted">Uses the operating system's trusted certificates.</span>
          {settings.verifyTls === false && (
            <span className="mt-1 flex items-center gap-1 text-xs text-warn">
              <TriangleExclamationPoint className="size-3.5" />
              Certificate checks are off for this request. Anyone on the network path could read or change the
              traffic.
            </span>
          )}
        </span>
      </label>
    </div>
  );
}
