import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { ipc, newId, toAppError } from "../lib/ipc";
import type { AppError, DataFile, RunEvent, RunItemResult, RunSummary } from "../lib/types";

/** State of one runner tab. */
export interface RunnerState {
  iterations: number;
  delayMs: number;
  stopOnFailure: boolean;
  data: DataFile | null;
  /** Set while a run is in progress. */
  runId: string | null;
  /** Request paths of the current or last run, in order. */
  requests: string[];
  /** Total iterations of the current or last run. */
  plannedIterations: number;
  results: RunItemResult[];
  summary: RunSummary | null;
  error: AppError | null;
  /** Environment the current or last run used (for reports). */
  environment: { path: string | null; name: string | null };
}

export type RunnerOptionsPatch = Partial<Pick<RunnerState, "iterations" | "delayMs" | "stopOnFailure">>;

interface RunnerStore {
  runs: Record<string, RunnerState>;
  ensure: (key: string) => void;
  setOptions: (key: string, patch: RunnerOptionsPatch) => void;
  chooseData: (key: string) => Promise<void>;
  clearData: (key: string) => void;
  start: (
    key: string,
    workspacePath: string,
    containerPath: string,
    environment: { path: string | null; name: string | null },
  ) => Promise<void>;
  cancel: (key: string) => void;
  remove: (key: string) => void;
  remap: (from: string, to: string) => void;
  reset: () => void;
}

export const freshRunner = (): RunnerState => ({
  iterations: 1,
  delayMs: 0,
  stopOnFailure: false,
  data: null,
  runId: null,
  requests: [],
  plannedIterations: 0,
  results: [],
  summary: null,
  error: null,
  environment: { path: null, name: null },
});

export const useRunner = create<RunnerStore>((set, get) => {
  const patch = (key: string, change: Partial<RunnerState>) =>
    set((s) => (s.runs[key] ? { runs: { ...s.runs, [key]: { ...s.runs[key], ...change } } } : {}));

  return {
    runs: {},

    ensure: (key) => {
      if (!get().runs[key]) set((s) => ({ runs: { ...s.runs, [key]: freshRunner() } }));
    },

    setOptions: (key, change) => patch(key, change),

    chooseData: async (key) => {
      try {
        const data = await ipc.runner.openDataFile();
        if (data) patch(key, { data, error: null });
      } catch (err) {
        patch(key, { error: toAppError(err) });
      }
    },

    clearData: (key) => patch(key, { data: null }),

    start: async (key, workspacePath, containerPath, environment) => {
      const state = get().runs[key];
      if (!state || state.runId) return;
      const runId = newId();
      patch(key, {
        runId,
        results: [],
        requests: [],
        plannedIterations: state.data ? state.data.rows.length : state.iterations,
        summary: null,
        error: null,
        environment,
      });
      // Live progress; the final summary below is authoritative.
      const unlisten = await listen<RunEvent>("runner-progress", (e) => {
        const ev = e.payload;
        if (ev.runId !== runId || get().runs[key]?.runId !== runId) return;
        if (ev.type === "started") patch(key, { requests: ev.requests, plannedIterations: ev.iterations });
        else patch(key, { results: [...(get().runs[key]?.results ?? []), ev.result] });
      });
      try {
        const summary = await ipc.runner.run(workspacePath, runId, {
          containerPath,
          environmentPath: environment.path,
          iterations: state.iterations,
          delayMs: state.delayMs,
          stopOnFailure: state.stopOnFailure,
          data: state.data?.rows ?? [],
        });
        if (get().runs[key]?.runId === runId) {
          patch(key, {
            runId: null,
            summary,
            results: summary.results,
            requests: summary.requests,
            plannedIterations: summary.iterations,
          });
        }
      } catch (err) {
        if (get().runs[key]?.runId === runId) patch(key, { runId: null, error: toAppError(err) });
      } finally {
        unlisten();
      }
    },

    cancel: (key) => {
      const runId = get().runs[key]?.runId;
      if (runId) void ipc.runner.cancel(runId).catch(() => {});
    },

    remove: (key) => {
      get().cancel(key);
      set((s) => {
        const { [key]: _removed, ...rest } = s.runs;
        return { runs: rest };
      });
    },

    remap: (from, to) =>
      set((s) => ({
        runs: Object.fromEntries(Object.entries(s.runs).map(([k, v]) => [k === from ? to : k, v])),
      })),

    reset: () => {
      for (const key of Object.keys(get().runs)) get().cancel(key);
      set({ runs: {} });
    },
  };
});
