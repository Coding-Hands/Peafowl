import { useState, type ReactNode } from "react";
import { FileUp, FolderOpen, Loader2, ShieldAlert } from "lucide-react";
import { importBruno } from "../interop/bruno";
import { type CollectionPlan, type PlanEnvironment, planStats, scriptNotes, withoutScripts } from "../interop/plan";
import { importPostman } from "../interop/postman";
import { ipc, toAppError } from "../lib/ipc";
import type { AppError } from "../lib/types";
import { selectTrusted, useApp } from "../store/app";
import { Button, Modal } from "./ui";

type Loaded =
  | { kind: "collection"; label: string; plan: CollectionPlan; notes: string[] }
  | { kind: "environment"; label: string; environments: PlanEnvironment[]; notes: string[] };

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Imports a Postman collection or environment, or a Bruno collection folder. */
export function InteropImportDialog() {
  const source = useApp((s) => s.interopImport);
  const setSource = useApp((s) => s.setInteropImport);
  const workspacePath = useApp((s) => s.workspace?.path);
  const trusted = useApp(selectTrusted);
  const showImported = useApp((s) => s.showImported);
  const applyWorkspace = useApp((s) => s.applyWorkspace);

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [name, setName] = useState("");
  const [withEnvs, setWithEnvs] = useState(true);
  const [withScripts, setWithScripts] = useState(true);

  const open = source === "postman" || source === "bruno";
  const reset = () => {
    setLoaded(null);
    setError(null);
    setBusy(null);
  };
  const close = () => {
    if (busy === "import") return;
    reset();
    setSource(null);
  };

  const show = (l: Loaded) => {
    setLoaded(l);
    if (l.kind === "collection") {
      setName(l.plan.name);
      setWithEnvs(true);
      // Scripts would run at once in a trusted workspace: the user opts in.
      setWithScripts(!trusted);
    }
  };

  const choose = async () => {
    setError(null);
    try {
      if (source === "postman") {
        const file = await ipc.interop.openFile("Import a Postman collection or environment", "Postman export (JSON)", ["json"]);
        if (!file) return;
        setBusy("Reading…");
        let json: unknown;
        try {
          json = JSON.parse(file.text);
        } catch {
          throw { kind: "invalidInput", message: `${file.fileName} isn't valid JSON.` } satisfies AppError;
        }
        const result = importPostman(json);
        if (result.kind === "collection") {
          show({ kind: "collection", label: file.path, plan: result.plan, notes: [...result.notes, ...scriptNotes(result.plan)] });
        } else show({ kind: "environment", label: file.path, environments: result.environments, notes: result.notes });
      } else {
        const folder = await ipc.interop.openBrunoFolder();
        if (!folder) return;
        setBusy("Reading…");
        const { plan, notes } = importBruno(folder.files, folder.folderName);
        show({ kind: "collection", label: folder.path, plan, notes: [...notes, ...scriptNotes(plan)] });
      }
    } catch (err) {
      setError(err instanceof Error ? { kind: "invalidInput", message: err.message } : toAppError(err));
    } finally {
      setBusy(null);
    }
  };

  const doImport = async () => {
    if (!loaded || !workspacePath) return;
    setBusy("import");
    setError(null);
    try {
      if (loaded.kind === "environment") {
        const { workspace } = await ipc.interop.importEnvironments(workspacePath, loaded.environments);
        applyWorkspace(workspace);
      } else {
        let plan: CollectionPlan = { ...loaded.plan, name: name.trim() || loaded.plan.name, environments: withEnvs ? loaded.plan.environments : [] };
        if (!withScripts) plan = withoutScripts(plan);
        const { result, workspace } = await ipc.interop.importCollection(workspacePath, plan);
        showImported(workspace, result.collectionPath);
      }
      reset();
      setSource(null);
    } catch (err) {
      setError(toAppError(err));
      setBusy(null);
    }
  };

  const title = source === "bruno" ? "Import Bruno collection" : "Import from Postman";
  const stats = loaded?.kind === "collection" ? planStats(loaded.plan) : null;

  return (
    <Modal open={open} onClose={close} title={title} className="w-[640px]">
      <div className="flex flex-col gap-4">
        {!loaded && (
          <>
            <p className="text-muted">
              {source === "bruno"
                ? "Choose a Bruno collection folder (the one with bruno.json). Requests, folders, auth, variables, scripts, assertions and environments are imported."
                : "Choose a Postman Collection v2.0/v2.1 export, or an environment export. Requests, folders, auth, variables and scripts are imported."}
            </p>
            <div>
              <Button variant="primary" onClick={choose} disabled={busy !== null}>
                {source === "bruno" ? <FolderOpen className="size-4" /> : <FileUp className="size-4" />}
                {source === "bruno" ? "Choose folder…" : "Choose file…"}
              </Button>
            </div>
          </>
        )}
        {busy && busy !== "import" && (
          <p className="flex items-center gap-2 text-muted" role="status">
            <Loader2 className="size-4 animate-spin" /> {busy}
          </p>
        )}
        {error && (
          <Note tone="danger">
            <p className="selectable whitespace-pre-wrap">{error.message}</p>
          </Note>
        )}

        {loaded && (
          <section aria-label="Import preview" className="flex flex-col gap-2 rounded-md border border-line bg-surface p-3">
            <p className="selectable truncate font-mono text-xs text-muted">{loaded.label}</p>
            {loaded.kind === "collection" && stats ? (
              <p>
                <span className="font-semibold">{loaded.plan.name}</span>{" "}
                <span className="text-muted">
                  · {plural(stats.requests, "request")} · {plural(stats.folders, "folder")}
                  {stats.scripts ? ` · ${plural(stats.scripts, "script")}` : ""}
                  {loaded.plan.environments.length ? ` · ${plural(loaded.plan.environments.length, "environment")}` : ""}
                </span>
              </p>
            ) : loaded.kind === "environment" ? (
              <ul className="list-disc pl-5">
                {loaded.environments.map((e) => (
                  <li key={e.name}>
                    <span className="font-semibold">{e.name}</span>{" "}
                    <span className="text-muted">
                      · {plural(e.variables.length, "variable")}
                      {e.variables.some((v) => v.secret) ? ` (${e.variables.filter((v) => v.secret).length} secret, stored in the credential store)` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
            {loaded.notes.length > 0 && (
              <div className="text-xs">
                <p className="text-muted">Not imported or changed:</p>
                <ul className="selectable max-h-40 list-disc overflow-auto pl-5">
                  {loaded.notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        )}

        {loaded?.kind === "collection" && stats && (
          <div className="flex flex-col gap-2">
            <label className="flex flex-col gap-1">
              <span className="font-medium">Collection name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} className="h-8 rounded-md border border-line bg-surface px-2 outline-none focus:border-accent" />
            </label>
            {loaded.plan.environments.length > 0 && (
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={withEnvs} onChange={(e) => setWithEnvs(e.target.checked)} className="accent-[var(--accent)]" />
                Create {plural(loaded.plan.environments.length, "environment")} ({loaded.plan.environments.map((e) => e.name).join(", ")})
              </label>
            )}
            {stats.scripts > 0 && (
              <>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={withScripts} onChange={(e) => setWithScripts(e.target.checked)} className="accent-[var(--accent)]" />
                  Import {plural(stats.scripts, "script")}
                </label>
                <Note tone="warn">
                  <p className="flex gap-2">
                    <ShieldAlert className="size-4 shrink-0 text-warn" />
                    {trusted
                      ? "This workspace is trusted, so imported scripts run as soon as you send these requests. They can read your variables and secrets. Import them only if you trust where this collection came from, and review them first."
                      : "Scripts don't run in this workspace until you trust it, so you can review them first."}
                  </p>
                </Note>
              </>
            )}
          </div>
        )}

        <div className="flex justify-end gap-2">
          {loaded && !busy && (
            <Button onClick={reset} className="mr-auto">
              Choose another
            </Button>
          )}
          <Button onClick={close} disabled={busy === "import"}>
            Cancel
          </Button>
          {loaded && (
            <Button variant="primary" onClick={doImport} disabled={busy !== null}>
              {busy === "import" && <Loader2 className="size-3.5 animate-spin" />}
              {loaded.kind === "environment" ? `Import ${plural(loaded.environments.length, "environment")}` : `Import ${plural(stats?.requests ?? 0, "request")}`}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}

function Note({ tone, children }: { tone: "warn" | "danger"; children: ReactNode }) {
  return (
    <div
      role={tone === "danger" ? "alert" : "note"}
      className={tone === "warn" ? "rounded-md border border-warn/40 bg-warn/10 p-2.5 text-xs" : "rounded-md border border-danger/40 bg-danger/10 p-2.5 text-xs"}
    >
      {children}
    </div>
  );
}
