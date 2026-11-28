import type { RunItemResult, RunSummary, TestResult } from "./types";

/** Every test result of one request execution (pre-request tests first). */
export function testsOf(r: RunItemResult): TestResult[] {
  return [...(r.preScript?.tests ?? []), ...(r.postScript?.tests ?? [])];
}

/** The script error of a request execution, if any. */
export function scriptErrorOf(r: RunItemResult): string | null {
  if (r.postScript?.error) return `Post-response script: ${r.postScript.error}`;
  if (r.preScript?.error) return `Pre-request script: ${r.preScript.error}`;
  return null;
}

export interface RunTotals {
  requests: number;
  failedRequests: number;
  tests: number;
  passedTests: number;
  failedTests: number;
  /** Average response time over requests that got a response. */
  averageMs: number | null;
}

export function totals(results: RunItemResult[]): RunTotals {
  let tests = 0;
  let passedTests = 0;
  let timed = 0;
  let totalMs = 0;
  for (const r of results) {
    for (const t of testsOf(r)) {
      tests++;
      if (t.passed) passedTests++;
    }
    if (r.timeMs !== null) {
      timed++;
      totalMs += r.timeMs;
    }
  }
  return {
    requests: results.length,
    failedRequests: results.filter((r) => !r.passed).length,
    tests,
    passedTests,
    failedTests: tests - passedTests,
    averageMs: timed ? totalMs / timed : null,
  };
}

export interface ReportMeta {
  /** Collection or folder name. */
  name: string;
  environment: string | null;
  /** Data file name, if any. */
  dataFile: string | null;
}

/** A self-describing JSON report (no response bodies, no variable values). */
export function jsonReport(summary: RunSummary, meta: ReportMeta): string {
  const report = {
    report: "chapi-client-run",
    version: 1,
    name: meta.name,
    path: summary.containerPath,
    environment: meta.environment,
    dataFile: meta.dataFile,
    startedAt: new Date(summary.startedAt).toISOString(),
    durationMs: Math.round(summary.durationMs),
    iterations: summary.iterations,
    cancelled: summary.cancelled,
    stoppedOnFailure: summary.stoppedOnFailure,
    scriptsTrusted: summary.scriptsTrusted,
    totals: totals(summary.results),
    results: summary.results.map((r) => ({
      iteration: r.iteration,
      name: r.name,
      path: r.path,
      method: r.method,
      url: r.url,
      status: r.status,
      statusText: r.statusText,
      timeMs: r.timeMs === null ? null : Math.round(r.timeMs * 10) / 10,
      size: r.size,
      passed: r.passed,
      error: r.error,
      scriptError: scriptErrorOf(r),
      scriptsSkipped: r.scriptsSkipped,
      tests: testsOf(r),
      logs: [...(r.preScript?.logs ?? []), ...(r.postScript?.logs ?? [])],
    })),
  };
  return JSON.stringify(report, null, 2) + "\n";
}

function xmlEscape(text: string): string {
  return (
    text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;")
      // Characters XML 1.0 can't contain at all.
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, "")
  );
}

const seconds = (ms: number | null) => ((ms ?? 0) / 1000).toFixed(3);

/**
 * JUnit XML, as read by CI systems: one test suite per request execution,
 * one test case per test. A request without tests is one case that fails if
 * the request failed.
 */
export function junitReport(summary: RunSummary, meta: ReportMeta): string {
  const suites: string[] = [];
  let allTests = 0;
  let allFailures = 0;
  let allErrors = 0;
  for (const r of summary.results) {
    const suiteName = summary.iterations > 1 ? `${r.name} (iteration ${r.iteration})` : r.name;
    const classname = xmlEscape(r.path.replace(/\.request\.json$/, "").replace(/\//g, "."));
    const cases: string[] = [];
    let failures = 0;
    let errors = 0;
    const requestError = r.error ?? scriptErrorOf(r);
    if (requestError) {
      errors++;
      cases.push(
        `    <testcase name="${xmlEscape(`${r.method} ${r.url}`)}" classname="${classname}" time="${seconds(r.timeMs)}">\n` +
          `      <error message="${xmlEscape(requestError)}"/>\n    </testcase>`,
      );
    }
    const tests = testsOf(r);
    for (const t of tests) {
      if (t.passed) {
        cases.push(`    <testcase name="${xmlEscape(t.name)}" classname="${classname}" time="0"/>`);
      } else {
        failures++;
        cases.push(
          `    <testcase name="${xmlEscape(t.name)}" classname="${classname}" time="0">\n` +
            `      <failure message="${xmlEscape(t.error ?? "Failed")}"/>\n    </testcase>`,
        );
      }
    }
    if (!requestError && tests.length === 0) {
      cases.push(`    <testcase name="${xmlEscape(`${r.method} ${r.url}`)}" classname="${classname}" time="${seconds(r.timeMs)}"/>`);
    }
    const logs = [...(r.preScript?.logs ?? []), ...(r.postScript?.logs ?? [])];
    const systemOut = logs.length
      ? `\n    <system-out>${xmlEscape(logs.map((l) => `[${l.level}] ${l.text}`).join("\n"))}</system-out>`
      : "";
    allTests += cases.length;
    allFailures += failures;
    allErrors += errors;
    suites.push(
      `  <testsuite name="${xmlEscape(suiteName)}" tests="${cases.length}" failures="${failures}" errors="${errors}" time="${seconds(r.timeMs)}">\n` +
        cases.join("\n") +
        systemOut +
        "\n  </testsuite>",
    );
  }
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<testsuites name="${xmlEscape(meta.name)}" tests="${allTests}" failures="${allFailures}" errors="${allErrors}" time="${seconds(summary.durationMs)}">\n` +
    suites.join("\n") +
    (suites.length ? "\n" : "") +
    `</testsuites>\n`
  );
}
