import { useState } from "react";
import { ArrowLeft, Loader2, Pencil, Save, Trash2 } from "lucide-react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { changeBodyType, statusTone } from "../lib/http";
import { exampleRequest, followsRequest } from "../lib/examples";
import { headerNameSuggestions, headerValueSuggestions } from "../lib/headers";
import type { Body, ExampleResponse, RequestExample } from "../lib/types";
import { cn, shortcutLabel } from "../lib/utils";
import { useApp } from "../store/app";
import { isDirty, useEditors, type Editor } from "../store/editors";
import { KeyValueTable } from "./KeyValueTable";
import { MethodPicker } from "./MethodPicker";
import { BodyEditor, TextBody } from "./RequestEditor";
import { Button, IconButton } from "./ui";

const EXAMPLE_LAYOUT = "example";

const EMPTY_RESPONSE: ExampleResponse = { status: 200, statusText: "OK", headers: [], body: { type: "none" } };

/**
 * One saved example of a request: the request it sent and the response it
 * got, both editable. Edits are part of the request's unsaved changes and
 * are saved with it.
 */
export function ExampleEditor({ tabKey, editor, index }: { tabKey: string; editor: Editor; index: number }) {
  const update = useEditors((s) => s.update);
  const savedLayout = useApp((s) => s.settings?.panelLayouts[EXAMPLE_LAYOUT]);
  const savePanelLayout = useApp((s) => s.savePanelLayout);
  const ex = editor.draft.examples[index];
  const setExample = (recipe: (ex: RequestExample) => RequestExample) =>
    update(tabKey, (d) => ({ ...d, examples: d.examples.map((e, i) => (i === index ? recipe(e) : e)) }));

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ExampleBar tabKey={tabKey} editor={editor} index={index} example={ex} />
      <div className="flex shrink-0 items-center gap-2 border-b border-line bg-surface px-3 pb-2">
        <input
          value={ex.summary}
          aria-label="Example summary"
          placeholder="Add a summary: what this example shows"
          onChange={(e) => setExample((x) => ({ ...x, summary: e.target.value }))}
          className="h-7 min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1.5 text-xs outline-none hover:border-line focus:border-accent focus:bg-app"
        />
      </div>
      {editor.saveError && (
        <p role="alert" className="selectable shrink-0 border-b border-line bg-surface px-3 py-1.5 text-xs text-danger">
          Could not save: {editor.saveError.message}
        </p>
      )}
      <Group
        id={EXAMPLE_LAYOUT}
        orientation="vertical"
        defaultLayout={savedLayout}
        onLayoutChanged={(layout, meta) => {
          if (meta.isUserInteraction) void savePanelLayout(EXAMPLE_LAYOUT, meta.requestedLayout ?? layout);
        }}
        className="min-h-0 flex-1"
      >
        <Panel id="example-request" defaultSize="45" minSize={140}>
          <ExampleRequestEditor editor={editor} example={ex} onChange={setExample} />
        </Panel>
        <Separator />
        <Panel id="example-response" minSize={120} className="bg-app">
          <ExampleResponseEditor
            response={ex.response ?? null}
            onChange={(response) => setExample((x) => ({ ...x, response }))}
          />
        </Panel>
      </Group>
    </div>
  );
}

function ExampleBar({ tabKey, editor, index, example }: { tabKey: string; editor: Editor; index: number; example: RequestExample }) {
  const closeExample = useApp((s) => s.closeExample);
  const renameExample = useApp((s) => s.renameExample);
  const deleteExample = useApp((s) => s.deleteExample);
  const saveActive = useApp((s) => s.saveActive);
  const update = useEditors((s) => s.update);
  const dirty = isDirty(editor);

  const useInRequest = () => {
    update(tabKey, (d) => {
      const r = exampleRequest(d, example);
      return {
        ...d,
        method: r.method,
        url: r.url,
        disabledParams: example.url == null ? d.disabledParams : [],
        headers: r.headers.map((h) => ({ ...h })),
        body: r.body,
      };
    });
    closeExample(tabKey);
  };

  return (
    <div className="flex shrink-0 items-center gap-2 bg-surface px-3 py-2">
      <button
        type="button"
        onClick={() => closeExample(tabKey)}
        title="Back to the request"
        className="flex min-w-0 shrink items-center gap-1 rounded px-1 py-0.5 text-muted hover:bg-hover hover:text-fg"
      >
        <ArrowLeft className="size-3.5 shrink-0" />
        <span className="truncate">{editor.draft.name}</span>
      </button>
      <span className="text-muted" aria-hidden>
        /
      </span>
      <h2 className="min-w-0 truncate font-medium" title={example.name}>
        {example.name}
      </h2>
      <IconButton label="Rename example" onClick={() => void renameExample(tabKey, index)}>
        <Pencil className="size-3.5" />
      </IconButton>
      <div className="ml-auto flex shrink-0 items-center gap-2">
        <Button onClick={useInRequest} title="Replace the request's method, URL, headers and body with this example's">
          Use in request
        </Button>
        <Button
          onClick={saveActive}
          disabled={!dirty || editor.saving}
          title={`Save to ${editor.filePath} (${shortcutLabel("Mod+S")})`}
        >
          {editor.saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
          {dirty ? "Save" : "Saved"}
        </Button>
        <IconButton label="Delete example" onClick={() => void deleteExample(tabKey, index)} className="size-8">
          <Trash2 className="size-4" />
        </IconButton>
      </div>
    </div>
  );
}

type RequestSection = "headers" | "body";

function ExampleRequestEditor({
  editor,
  example,
  onChange,
}: {
  editor: Editor;
  example: RequestExample;
  onChange: (recipe: (ex: RequestExample) => RequestExample) => void;
}) {
  const [section, setSection] = useState<RequestSection>("body");
  const req = exampleRequest(editor.draft, example);
  const headerCount = req.headers.filter((h) => h.enabled !== false && h.key).length;

  return (
    <section aria-label="Example request" className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-y border-line bg-surface px-3 py-2">
        <MethodPicker value={req.method} onChange={(method) => onChange((x) => ({ ...x, method }))} />
        <input
          value={req.url}
          aria-label="Example URL"
          spellCheck={false}
          onChange={(e) => onChange((x) => ({ ...x, url: e.target.value }))}
          className="h-8 min-w-0 flex-1 rounded-md border border-line bg-app px-2.5 font-mono text-[12.5px] outline-none focus:border-accent"
        />
      </div>
      {followsRequest(example) && (
        <p className="shrink-0 border-b border-line bg-surface px-3 py-1.5 text-xs text-muted">
          This example doesn't store its own {missingParts(example)}, so the request's are shown. Changing them here
          stores them in the example.
        </p>
      )}
      <SectionTabs
        label="Example request sections"
        sections={[
          { id: "body", label: "Body", badge: example.body.type === "none" ? undefined : example.body.type.toUpperCase() },
          { id: "headers", label: "Headers", badge: headerCount ? String(headerCount) : undefined },
        ]}
        value={section}
        onChange={setSection}
      />
      <div role="tabpanel" className="min-h-0 flex-1 overflow-auto">
        {section === "headers" && (
          <div className="p-3">
            <KeyValueTable
              label="Example request headers"
              rows={req.headers}
              keyPlaceholder="Header"
              keySuggestions={headerNameSuggestions()}
              valueSuggestions={headerValueSuggestions}
              onChange={(headers) => onChange((x) => ({ ...x, headers }))}
            />
          </div>
        )}
        {section === "body" && <BodyEditor body={example.body} examples={[]} onChange={(body) => onChange((x) => ({ ...x, body }))} />}
      </div>
    </section>
  );
}

function missingParts(ex: RequestExample): string {
  const parts = [ex.method == null && "method", ex.url == null && "URL", ex.headers == null && "headers"].filter(
    (p): p is string => !!p,
  );
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} or ${parts[parts.length - 1]}` : parts[0];
}

type ResponseSection = "body" | "headers";

const TONE_CLASSES = {
  success: "text-ok",
  redirect: "text-info",
  client: "text-warn",
  server: "text-danger",
  info: "text-muted",
} as const;

function ExampleResponseEditor({
  response,
  onChange,
}: {
  response: ExampleResponse | null;
  onChange: (response: ExampleResponse | null) => void;
}) {
  const [section, setSection] = useState<ResponseSection>("body");
  if (!response) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-muted">
        <p>This example has no saved response.</p>
        <Button onClick={() => onChange(EMPTY_RESPONSE)}>Add a response</Button>
      </div>
    );
  }
  const set = (change: Partial<ExampleResponse>) => onChange({ ...response, ...change });

  return (
    <section aria-label="Example response" className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-1.5 text-xs">
        <label className="flex items-center gap-1.5">
          <span className="text-muted">Status</span>
          <input
            type="number"
            min={100}
            max={999}
            value={response.status}
            aria-label="Response status code"
            onChange={(e) => set({ status: Math.min(999, Math.max(0, Math.trunc(Number(e.target.value) || 0))) })}
            className={cn(
              "h-7 w-16 rounded-md border border-line bg-surface px-1.5 font-mono font-semibold outline-none focus:border-accent",
              TONE_CLASSES[statusTone(response.status)],
            )}
          />
        </label>
        <input
          value={response.statusText}
          aria-label="Response status text"
          placeholder="Status text"
          onChange={(e) => set({ statusText: e.target.value })}
          className="h-7 w-40 min-w-0 rounded-md border border-line bg-surface px-1.5 outline-none focus:border-accent"
        />
        <button
          type="button"
          onClick={() => onChange(null)}
          className="ml-auto flex items-center gap-1 rounded px-1.5 py-0.5 text-muted hover:bg-hover hover:text-fg"
        >
          <Trash2 className="size-3.5" />
          Remove response
        </button>
      </div>
      <SectionTabs
        label="Example response sections"
        sections={[
          { id: "body", label: "Body", badge: response.body.type === "none" ? undefined : response.body.type.toUpperCase() },
          { id: "headers", label: "Headers", badge: response.headers.length ? String(response.headers.length) : undefined },
        ]}
        value={section}
        onChange={setSection}
      />
      <div role="tabpanel" className="min-h-0 flex-1 overflow-auto">
        {section === "body" && <ResponseBodyEditor body={response.body} onChange={(body) => set({ body })} />}
        {section === "headers" && (
          <div className="p-3">
            <KeyValueTable
              label="Example response headers"
              rows={response.headers}
              allowDisable={false}
              keyPlaceholder="Header"
              onChange={(headers) => set({ headers })}
            />
          </div>
        )}
      </div>
    </section>
  );
}

const RESPONSE_BODY_TYPES = [
  { type: "none", label: "None" },
  { type: "json", label: "JSON" },
  { type: "xml", label: "XML" },
  { type: "text", label: "Text" },
] as const;

/** A response body is text: JSON, XML or plain text (HTML included). */
function ResponseBodyEditor({ body, onChange }: { body: Body; onChange: (body: Body) => void }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div role="radiogroup" aria-label="Response body type" className="flex shrink-0 flex-wrap gap-1 px-3 pt-2.5 pb-2">
        {RESPONSE_BODY_TYPES.map(({ type, label }) => (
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
            {label}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1">
        {body.type === "none" && <p className="px-3 text-muted">The response has no body.</p>}
        {(body.type === "json" || body.type === "xml" || body.type === "text") && <TextBody body={body} onChange={onChange} />}
        {body.type !== "none" && body.type !== "json" && body.type !== "xml" && body.type !== "text" && (
          <p className="px-3 text-muted">This body type can't be shown for a response. Choose another type to replace it.</p>
        )}
      </div>
    </div>
  );
}

function SectionTabs<T extends string>({
  label,
  sections,
  value,
  onChange,
}: {
  label: string;
  sections: { id: T; label: string; badge?: string }[];
  value: T;
  onChange: (id: T) => void;
}) {
  return (
    <div role="tablist" aria-label={label} className="flex shrink-0 gap-1 border-b border-line px-3">
      {sections.map((s) => (
        <button
          key={s.id}
          type="button"
          role="tab"
          aria-selected={value === s.id}
          onClick={() => onChange(s.id)}
          className={cn(
            "-mb-px flex items-center gap-1.5 border-b-2 px-2 py-1.5",
            value === s.id ? "border-accent text-fg" : "border-transparent text-muted hover:text-fg",
          )}
        >
          {s.label}
          {s.badge && <span className="rounded bg-hover px-1 text-[10px] text-muted">{s.badge}</span>}
        </button>
      ))}
    </div>
  );
}
