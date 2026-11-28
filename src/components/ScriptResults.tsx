import { CircleCheck, CircleX } from "lucide-react";
import type { LogLine, ScriptOutcome, TestResult } from "../lib/types";
import { cn } from "../lib/utils";

/** All test results of a send, pre-request tests first. */
export function allTests(pre: ScriptOutcome | null, post: ScriptOutcome | null): TestResult[] {
  return [...(pre?.tests ?? []), ...(post?.tests ?? [])];
}

export function allLogs(pre: ScriptOutcome | null, post: ScriptOutcome | null): (LogLine & { phase: string })[] {
  return [
    ...(pre?.logs ?? []).map((l) => ({ ...l, phase: "pre-request" })),
    ...(post?.logs ?? []).map((l) => ({ ...l, phase: "post-response" })),
  ];
}

export function TestList({ tests, empty = "No tests ran." }: { tests: TestResult[]; empty?: string }) {
  if (tests.length === 0) return <p className="p-3 text-muted">{empty}</p>;
  return (
    <ul className="selectable text-xs" aria-label="Test results">
      {tests.map((t, i) => (
        <li key={i} className="flex items-start gap-2 border-b border-line px-3 py-1.5">
          {t.passed ? (
            <CircleCheck className="mt-px size-3.5 shrink-0 text-ok" aria-label="Passed" />
          ) : (
            <CircleX className="mt-px size-3.5 shrink-0 text-danger" aria-label="Failed" />
          )}
          <div className="min-w-0">
            <p>{t.name}</p>
            {t.error && <p className="font-mono break-words text-danger">{t.error}</p>}
          </div>
        </li>
      ))}
    </ul>
  );
}

const LEVEL_CLASSES: Record<string, string> = {
  error: "text-danger",
  warn: "text-warn",
  info: "text-info",
  debug: "text-muted",
  log: "",
};

export function ConsoleList({ logs }: { logs: (LogLine & { phase?: string })[] }) {
  if (logs.length === 0) return <p className="p-3 text-muted">Nothing was logged. Use console.log() in a script.</p>;
  return (
    <ol className="selectable font-mono text-xs" aria-label="Console output">
      {logs.map((l, i) => (
        <li key={i} className={cn("flex gap-2 border-b border-line px-3 py-1 whitespace-pre-wrap", LEVEL_CLASSES[l.level])}>
          {l.phase && <span className="shrink-0 text-muted">{l.phase === "pre-request" ? "pre" : "post"}</span>}
          <span className="min-w-0 break-words">{l.text}</span>
        </li>
      ))}
    </ol>
  );
}

/** "3/4 passed" style summary, coloured by outcome. */
export function TestCount({ tests }: { tests: TestResult[] }) {
  if (!tests.length) return null;
  const passed = tests.filter((t) => t.passed).length;
  return (
    <span className={cn("text-[10px]", passed === tests.length ? "text-ok" : "text-danger")}>
      {passed}/{tests.length}
    </span>
  );
}
