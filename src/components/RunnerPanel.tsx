import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, CircleCheck, CircleX, FileSpreadsheet, Loader2, Play, Square, X } from "lucide-react";
import { formatBytes, formatDuration } from "../lib/http";
import { ipc, toAppError } from "../lib/ipc";
import { jsonReport, junitReport, scriptErrorOf, testsOf, totals } from "../lib/reports";
import type { RunItemResult, TreeNode } from "../lib/types";
import { cn, methodClass, methodLabel } from "../lib/utils";
import { nodeForPath, selectTrusted, selectedEnvironment, useApp, type Tab } from "../store/app";
import { useRunner } from "../store/runner";
import { ConsoleList, TestList } from "./ScriptResults";
import { TrustBanner } from "./ScriptsEditor";
import { Button } from "./ui";

/** Requests under a collection or folder, in tree order. */
export function requestsUnder(node: TreeNode | null): TreeNode[] {
  if (!node) return [];
  return node.children.flatMap((c) => (c.kind === "request" ? [c] : requestsUnder(c)));
}

const fileSafe = (name: string) => name.replace(/[\\/:*?"<>|]+/g, "-").trim() || "run";

export function RunnerPanel({ tab }: { tab: Tab }) {
  const state = useRunner((s) => s.runs[tab.key]);
  const ensure = useRunner((s) => s.ensure);
  const setOptions = useRunner((s) => s.setOptions);
  const chooseData = useRunner((s) => s.chooseData);
  const clearData = useRunner((s) => s.clearData);
  const start = useRunner((s) => s.start);
  const cancel = useRunner((s) => s.cancel);
  const node = useApp((s) => nodeForPath(s.workspace, tab.path));
  const workspacePath = useApp((s) => s.workspace?.path);
  const env = useApp(selectedEnvironment);
  const trusted = useApp(selectTrusted);
  const showError = useApp((s) => s.showError);
  const [onlyFailed, setOnlyFailed] = useState(false);

  const planned = useMemo(() => requestsUnder(node), [node]);
  useEffect(() => {
    ensure(tab.key);
  }, [tab.key, ensure]);
  if (!state) return null;
  if (!node || !tab.path) {
    return <p className="p-4 text-muted">This collection or folder no longer exists.</p>;
  }

  const running = state.runId !== null;
  const t = totals(state.results);
  const perIteration = state.requests.length || planned.length;
  const expected = perIteration * (state.plannedIterations || 1);
  const progress = expected ? Math.min(1, state.results.length / expected) : 0;
  const shown = onlyFailed ? state.results.filter((r) => !r.passed) : state.results;
  const summary = state.summary;

  const exportReport = async (kind: "json" | "junit") => {
    if (!summary) return;
    const meta = { name: node.name, environment: state.environment.name, dataFile: state.data?.fileName ?? null };
    try {
      if (kind === "json") {
        await ipc.saveTextFile("Export test report", `${fileSafe(node.name)} report.json`, "JSON report", "json", jsonReport(summary, meta));
      } else {
        await ipc.saveTextFile("Export JUnit report", `${fileSafe(node.name)} junit.xml`, "JUnit XML", "xml", junitReport(summary, meta));
      }
    } catch (err) {
      showError(toAppError(err));
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-col gap-3 border-b border-line p-4">
        <div>
          <h2 className="text-base font-semibold">Run {node.name}</h2>
          <p className="text-xs text-muted">
            {planned.length} request{planned.length === 1 ? "" : "s"} in tree order, as saved on disk ·{" "}
            {env ? `environment ${env.name}` : "no environment"}
          </p>
        </div>
        {!trusted && <TrustBanner />}
        <fieldset disabled={running} className="flex flex-wrap items-end gap-4">
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted">Iterations</span>
            <input
              type="number"
              min={1}
              max={10000}
              value={state.data ? state.data.rows.length : state.iterations}
              disabled={!!state.data}
              title={state.data ? "One iteration per data row" : undefined}
              onChange={(e) => setOptions(tab.key, { iterations: Math.max(1, Math.min(10000, Number(e.target.value) || 1)) })}
              className="h-8 w-24 rounded-md border border-line bg-surface px-2 outline-none focus:border-accent disabled:opacity-60"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted">Delay between requests (ms)</span>
            <input
              type="number"
              min={0}
              max={600000}
              step={100}
              value={state.delayMs}
              onChange={(e) => setOptions(tab.key, { delayMs: Math.max(0, Math.min(600000, Number(e.target.value) || 0)) })}
              className="h-8 w-32 rounded-md border border-line bg-surface px-2 outline-none focus:border-accent"
            />
          </label>
          <div className="flex flex-col gap-1">
            <span className="text-xs text-muted">Data file</span>
            {state.data ? (
              <div className="flex h-8 items-center gap-2 rounded-md border border-line bg-surface px-2 text-xs">
                <FileSpreadsheet className="size-3.5 text-muted" />
                <span className="font-medium">{state.data.fileName}</span>
                <span className="text-muted" title={state.data.columns.join(", ")}>
                  {state.data.rows.length} row{state.data.rows.length === 1 ? "" : "s"} · {state.data.columns.slice(0, 4).join(", ")}
                  {state.data.columns.length > 4 ? "…" : ""}
                </span>
                <button type="button" aria-label="Remove data file" onClick={() => clearData(tab.key)} className="rounded p-0.5 text-muted hover:bg-hover hover:text-fg">
                  <X className="size-3.5" />
                </button>
              </div>
            ) : (
              <Button onClick={() => void chooseData(tab.key)}>
                <FileSpreadsheet className="size-4" /> Choose CSV or JSON…
              </Button>
            )}
          </div>
          <label className="flex h-8 items-center gap-2">
            <input
              type="checkbox"
              checked={state.stopOnFailure}
              onChange={(e) => setOptions(tab.key, { stopOnFailure: e.target.checked })}
              className="accent-[var(--accent)]"
            />
            Stop on first failure
          </label>
        </fieldset>
        <div className="flex flex-wrap items-center gap-2">
          {running ? (
            <Button onClick={() => cancel(tab.key)}>
              <Square className="size-3.5" /> Stop
            </Button>
          ) : (
            <Button
              variant="primary"
              disabled={!workspacePath || planned.length === 0}
              onClick={() => workspacePath && void start(tab.key, workspacePath, tab.path!, { path: env?.path ?? null, name: env?.name ?? null })}
            >
              <Play className="size-3.5" /> Run
            </Button>
          )}
          {summary && !running && (
            <>
              <Button onClick={() => void exportReport("json")}>Export JSON</Button>
              <Button onClick={() => void exportReport("junit")}>Export JUnit XML</Button>
            </>
          )}
          {(running || state.results.length > 0) && (
            <div className="ml-auto flex items-center gap-3 text-xs" aria-live="polite">
              {running && <Loader2 className="size-3.5 animate-spin text-muted" />}
              <span>
                <span className="text-muted">Requests</span> {state.results.length}
                {running && expected ? `/${expected}` : ""}
                {t.failedRequests > 0 && <span className="text-danger"> · {t.failedRequests} failed</span>}
              </span>
              <span>
                <span className="text-muted">Tests</span> <span className="text-ok">{t.passedTests} passed</span>
                {t.failedTests > 0 && <span className="text-danger"> · {t.failedTests} failed</span>}
              </span>
              {t.averageMs !== null && (
                <span>
                  <span className="text-muted">Avg</span> {formatDuration(t.averageMs)}
                </span>
              )}
            </div>
          )}
        </div>
        {running && (
          <div className="h-1 overflow-hidden rounded bg-hover" role="progressbar" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
            <div className="h-full bg-accent transition-[width]" style={{ width: `${progress * 100}%` }} />
          </div>
        )}
        {state.error && (
          <p role="alert" className="selectable rounded-md border border-danger/40 bg-danger/10 p-2 text-xs">
            {state.error.message}
          </p>
        )}
        {summary && !running && (
          <p className="text-xs text-muted" role="status">
            {summary.cancelled
              ? "Run stopped."
              : summary.stoppedOnFailure
                ? "Run stopped at the first failure."
                : `Run finished in ${formatDuration(summary.durationMs)}.`}
            {!summary.scriptsTrusted && summary.results.some((r) => r.scriptsSkipped) && " Scripts were skipped (workspace not trusted)."}
          </p>
        )}
      </div>

      {state.results.length > 0 && (
        <div className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-1.5 text-xs">
          <div role="radiogroup" aria-label="Show results" className="flex gap-1">
            {[
              { id: false, label: "All" },
              { id: true, label: "Failed" },
            ].map((o) => (
              <button
                key={o.label}
                type="button"
                role="radio"
                aria-checked={onlyFailed === o.id}
                onClick={() => setOnlyFailed(o.id)}
                className={cn("rounded px-1.5 py-0.5", onlyFailed === o.id ? "bg-hover text-fg" : "text-muted hover:text-fg")}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>
      )}
      <ol aria-label="Run results" className="min-h-0 flex-1 overflow-auto">
        {shown.map((r) => (
          <ResultRow key={`${r.iteration}:${r.index}`} result={r} showIteration={state.plannedIterations > 1} />
        ))}
      </ol>
    </div>
  );
}

function ResultRow({ result: r, showIteration }: { result: RunItemResult; showIteration: boolean }) {
  const [open, setOpen] = useState(!r.passed);
  const tests = testsOf(r);
  const logs = [...(r.preScript?.logs ?? []).map((l) => ({ ...l, phase: "pre-request" })), ...(r.postScript?.logs ?? []).map((l) => ({ ...l, phase: "post-response" }))];
  const scriptError = scriptErrorOf(r);
  const passedTests = tests.filter((t) => t.passed).length;
  return (
    <li className="border-b border-line">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 px-4 py-1.5 text-left hover:bg-hover"
      >
        {open ? <ChevronDown className="size-3.5 shrink-0 text-muted" /> : <ChevronRight className="size-3.5 shrink-0 text-muted" />}
        {r.passed ? (
          <CircleCheck className="size-4 shrink-0 text-ok" aria-label="Passed" />
        ) : (
          <CircleX className="size-4 shrink-0 text-danger" aria-label="Failed" />
        )}
        {showIteration && <span className="w-8 shrink-0 text-xs text-muted">#{r.iteration}</span>}
        <span className={cn("w-12 shrink-0 font-mono text-[10px] font-semibold", methodClass(r.method))}>{methodLabel(r.method)}</span>
        <span className="min-w-0 flex-1 truncate">{r.name}</span>
        {tests.length > 0 && (
          <span className={cn("shrink-0 text-xs", passedTests === tests.length ? "text-ok" : "text-danger")}>
            {passedTests}/{tests.length} tests
          </span>
        )}
        <span className="w-24 shrink-0 text-right font-mono text-xs">{r.status !== null ? `${r.status}` : <span className="text-danger">error</span>}</span>
        <span className="w-16 shrink-0 text-right text-xs text-muted">{r.timeMs !== null ? formatDuration(r.timeMs) : "—"}</span>
      </button>
      {open && (
        <div className="flex flex-col gap-2 pb-3 pl-14 pr-4 text-xs">
          <p className="selectable font-mono break-all text-muted">
            {r.method} {r.url}
            {r.size !== null && ` · ${formatBytes(r.size)}`}
            {r.statusText ? ` · ${r.status} ${r.statusText}` : ""}
          </p>
          {r.error && <p className="selectable text-danger">{r.error}</p>}
          {scriptError && !r.error && <p className="selectable text-danger">{scriptError}</p>}
          {r.scriptsSkipped && <p className="text-warn">Scripts skipped: the workspace isn't trusted.</p>}
          {tests.length > 0 && (
            <div className="rounded-md border border-line">
              <TestList tests={tests} />
            </div>
          )}
          {logs.length > 0 && (
            <div className="rounded-md border border-line">
              <ConsoleList logs={logs} />
            </div>
          )}
        </div>
      )}
    </li>
  );
}
