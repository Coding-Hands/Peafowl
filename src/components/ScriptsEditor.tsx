import { useState } from "react";
import { ShieldAlert } from "lucide-react";
import type { Scripts } from "../lib/types";
import { cn } from "../lib/utils";
import { selectTrusted, useApp } from "../store/app";
import { CodeEditor } from "./CodeEditor";
import { Button } from "./ui";

type Phase = "preRequest" | "postResponse";

const SNIPPETS: Record<Phase, { label: string; code: string }[]> = {
  preRequest: [
    { label: "Set a variable", code: 'vars.set("requestId", utils.uuid());' },
    { label: "Add a header", code: 'req.setHeader("X-Request-Id", utils.uuid());' },
    { label: "Timestamp", code: 'vars.set("now", new Date().toISOString());' },
    { label: "Log", code: 'console.log("Sending", req.method, req.url);' },
  ],
  postResponse: [
    { label: "Status is 200", code: 'test("Status is 200", () => {\n  expect(res.status).to.equal(200);\n});' },
    {
      label: "JSON field exists",
      code: 'test("Response has an id", () => {\n  expect(res.json().id).to.exist;\n});',
    },
    { label: "Response time", code: 'test("Responds in under 1 s", () => {\n  expect(res.time).to.be.below(1000);\n});' },
    { label: "Save a value", code: 'vars.set("token", res.json().token);' },
  ],
};

const PLACEHOLDERS: Record<Phase, string> = {
  preRequest: "// Runs before the request is sent.\n// vars.set(\"nonce\", utils.uuid());\n// req.setHeader(\"X-Nonce\", vars.get(\"nonce\"));",
  postResponse:
    '// Runs after the response arrives.\n// test("Status is 200", () => {\n//   expect(res.status).to.equal(200);\n// });',
};

/** Banner shown when this workspace's scripts are not allowed to run. */
export function TrustBanner({ className }: { className?: string }) {
  const setTrust = useApp((s) => s.setTrust);
  return (
    <div role="note" className={cn("flex items-start gap-2 rounded-md border border-warn/40 bg-warn/10 p-2.5 text-xs", className)}>
      <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warn" />
      <p className="flex-1">
        Scripts in this workspace don&apos;t run until you trust it. Review the scripts first: they can read your variables and secrets
        and send them in requests.
      </p>
      <Button className="h-7 shrink-0 text-xs" onClick={() => void setTrust(true)}>
        Trust workspace…
      </Button>
    </div>
  );
}

export function ScriptsSection({ scripts, onChange }: { scripts: Scripts; onChange: (scripts: Scripts) => void }) {
  const [phase, setPhase] = useState<Phase>(scripts.preRequest.trim() && !scripts.postResponse.trim() ? "preRequest" : "postResponse");
  const trusted = useApp(selectTrusted);
  const has = (p: Phase) => scripts[p].trim().length > 0;
  const insert = (code: string) => {
    const current = scripts[phase].replace(/\s+$/, "");
    onChange({ ...scripts, [phase]: current ? `${current}\n\n${code}\n` : `${code}\n` });
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3">
      {!trusted && (has("preRequest") || has("postResponse")) && <TrustBanner />}
      <div className="flex flex-wrap items-center gap-2">
        <div role="radiogroup" aria-label="Script" className="flex rounded-md border border-line p-0.5">
          {(["preRequest", "postResponse"] as Phase[]).map((p) => (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={phase === p}
              onClick={() => setPhase(p)}
              className={cn("flex items-center gap-1.5 rounded px-2 py-0.5", phase === p ? "bg-hover text-fg" : "text-muted hover:text-fg")}
            >
              {p === "preRequest" ? "Pre-request" : "Post-response"}
              {has(p) && <span className="size-1.5 rounded-full bg-accent" aria-label="(has a script)" />}
            </button>
          ))}
        </div>
        <label className="ml-auto flex items-center gap-1.5 text-xs text-muted">
          Insert
          <select
            aria-label="Insert snippet"
            value=""
            onChange={(e) => {
              const s = SNIPPETS[phase][Number(e.target.value)];
              if (s) insert(s.code);
            }}
            className="h-7 rounded-md border border-line bg-surface px-1 text-fg"
          >
            <option value="">Snippet…</option>
            {SNIPPETS[phase].map((s, i) => (
              <option key={s.label} value={i}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="min-h-40 flex-1 overflow-hidden rounded-md border border-line">
        <CodeEditor
          key={phase}
          language="javascript"
          value={scripts[phase]}
          onChange={(code) => onChange({ ...scripts, [phase]: code })}
          placeholder={PLACEHOLDERS[phase]}
          ariaLabel={phase === "preRequest" ? "Pre-request script" : "Post-response script"}
        />
      </div>
      <p className="text-xs text-muted">
        JavaScript, run in a sandbox with no file or network access (5 s and 64 MB limits). Use <code className="font-mono">req</code>,{" "}
        <code className="font-mono">res</code>, <code className="font-mono">vars</code>, <code className="font-mono">test()</code> and{" "}
        <code className="font-mono">expect()</code>; common <code className="font-mono">pm.*</code> calls work too. Variables set by scripts
        are kept in memory for this session.
      </p>
    </div>
  );
}
