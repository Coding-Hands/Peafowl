import { describe, expect, it } from "vitest";
import { jsonReport, junitReport, totals } from "./reports";
import type { RunItemResult, RunSummary, ScriptOutcome } from "./types";

const script = (tests: [string, boolean][], extra: Partial<ScriptOutcome> = {}): ScriptOutcome => ({
  tests: tests.map(([name, passed]) => ({ name, passed, error: passed ? null : `expected <a> & "b"` })),
  logs: [],
  vars: {},
  error: null,
  durationMs: 1,
  ...extra,
});

const result = (over: Partial<RunItemResult>): RunItemResult => ({
  iteration: 1,
  index: 0,
  path: "collections/Shop/Login.request.json",
  name: "Login",
  method: "POST",
  url: "https://api/login",
  status: 200,
  statusText: "OK",
  timeMs: 120,
  size: 10,
  error: null,
  preScript: null,
  postScript: null,
  scriptsSkipped: false,
  passed: true,
  ...over,
});

const summary = (results: RunItemResult[]): RunSummary => ({
  runId: "r",
  containerPath: "collections/Shop",
  iterations: 1,
  requests: [],
  results,
  cancelled: false,
  stoppedOnFailure: false,
  startedAt: Date.UTC(2026, 10, 28, 9, 0, 0),
  durationMs: 1500,
  scriptsTrusted: true,
});

const meta = { name: "Shop", environment: "Dev", dataFile: null };

describe("run reports", () => {
  const results = [
    result({ postScript: script([["ok", true], ["has id", false]], { logs: [{ level: "log", text: "hi <there>" }] }), passed: false }),
    result({ name: "Health", path: "collections/Shop/Health.request.json", method: "GET", url: "https://api/health", timeMs: 80 }),
    result({ name: "Broken", status: null, statusText: null, timeMs: null, size: null, error: "Could not connect: refused", passed: false }),
  ];

  it("totals tests and requests", () => {
    expect(totals(results)).toEqual({ requests: 3, failedRequests: 2, tests: 2, passedTests: 1, failedTests: 1, averageMs: 100 });
  });

  it("writes JSON without response bodies", () => {
    const report = JSON.parse(jsonReport(summary(results), meta));
    expect(report).toMatchObject({ report: "chapi-client-run", version: 1, name: "Shop", environment: "Dev", startedAt: "2026-11-28T09:00:00.000Z" });
    expect(report.results).toHaveLength(3);
    expect(report.results[0].tests[1]).toEqual({ name: "has id", passed: false, error: 'expected <a> & "b"' });
    expect(report.results[0].logs[0].text).toBe("hi <there>");
    expect(report.results[2].error).toContain("refused");
  });

  it("writes escaped JUnit XML with failures and errors", () => {
    const xml = junitReport(summary(results), meta);
    expect(xml).toContain('<testsuites name="Shop" tests="4" failures="1" errors="1" time="1.500">');
    expect(xml).toContain('<testcase name="has id" classname="collections.Shop.Login" time="0">');
    expect(xml).toContain('<failure message="expected &lt;a&gt; &amp; &quot;b&quot;"/>');
    expect(xml).toContain("<system-out>[log] hi &lt;there&gt;</system-out>");
    // A request without tests is a single case named after it.
    expect(xml).toContain('<testcase name="GET https://api/health" classname="collections.Shop.Health" time="0.080"/>');
    expect(xml).toContain('<error message="Could not connect: refused"/>');
    // Well-formed.
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    expect(doc.getElementsByTagName("parsererror")).toHaveLength(0);
    expect(doc.getElementsByTagName("testcase")).toHaveLength(4);
  });

  it("labels iterations and strips characters XML can't hold", () => {
    const s = { ...summary([result({ iteration: 2, name: "A\u0001B" })]), iterations: 2 };
    const xml = junitReport(s, meta);
    expect(xml).toContain('<testsuite name="AB (iteration 2)"');
  });
});
