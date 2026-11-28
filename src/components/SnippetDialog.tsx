import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { generateSnippet, SNIPPET_LANGUAGES, type SnippetLanguage } from "../lib/snippets";
import { toAppError } from "../lib/ipc";
import { withInheritedHeaders } from "../lib/http";
import { cn } from "../lib/utils";
import { useApp } from "../store/app";
import { useEditors } from "../store/editors";
import { CodeEditor } from "./CodeEditor";
import { Button, Modal } from "./ui";

export function SnippetDialog() {
  const open = useApp((s) => s.snippetOpen);
  const setOpen = useApp((s) => s.setSnippetOpen);
  const activeTab = useApp((s) => s.activeTab);
  const draft = useEditors((s) => (activeTab ? s.editors[activeTab]?.draft : undefined));
  const effectiveAuth = useEditors((s) => (activeTab ? s.editors[activeTab]?.inspection?.auth.effective.auth : undefined));
  const showError = useApp((s) => s.showError);
  const [language, setLanguage] = useState<SnippetLanguage>("curl");
  const [copied, setCopied] = useState(false);
  const inherited = useEditors((s) => (activeTab ? s.editors[activeTab]?.inspection?.inheritedHeaders : undefined));
  const code = draft ? generateSnippet(withInheritedHeaders(draft, inherited), language, effectiveAuth ?? draft.auth) : "";

  return (
    <Modal open={open && !!draft} onClose={() => setOpen(false)} title="Generate code" className="w-[760px]">
      <div className="flex flex-col gap-3">
        <div role="radiogroup" aria-label="Language" className="flex gap-1">
          {SNIPPET_LANGUAGES.map((l) => (
            <button
              key={l.id}
              type="button"
              role="radio"
              aria-checked={language === l.id}
              onClick={() => setLanguage(l.id)}
              className={cn(
                "rounded-md border px-2 py-1 text-xs",
                language === l.id ? "border-accent text-fg" : "border-line text-muted hover:bg-hover",
              )}
            >
              {l.label}
            </button>
          ))}
        </div>
        <div className="h-80 overflow-hidden rounded-md border border-line">
          <CodeEditor ariaLabel="Generated code" readOnly value={code} />
        </div>
        <p className="text-xs text-muted">
          Variables like <code className="font-mono">{"{{base_url}}"}</code> are left as written.
        </p>
        <div className="flex justify-end">
          <Button
            variant="primary"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(code);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              } catch (err) {
                showError(toAppError(err));
              }
            }}
          >
            {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
            {copied ? "Copied" : "Copy to clipboard"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
