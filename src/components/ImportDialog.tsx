import { useState, type ReactNode } from "react";
import { FileUp, Globe, Loader2, TriangleExclamationPoint } from "lucide-react";
import { ipc, toAppError } from "../lib/ipc";
import type { AppError } from "../lib/types";
import { loadInWorker } from "../openapi/client";
import type { LoadOutput, SpecSource } from "../openapi/load";
import { useApp } from "../store/app";
import { Button, Modal } from "./ui";

type Loaded = Extract<LoadOutput, { status: "ok" }>;

interface Source {
  text: string;
  source: SpecSource;
  token: string | null;
  label: string;
}

/** Imports an OpenAPI 3.0/3.1 (or Swagger 2.0) document as a new collection. */
export function ImportDialog() {
  const open = useApp((s) => s.importOpen);
  const setOpen = useApp((s) => s.setImportOpen);
  const workspacePath = useApp((s) => s.workspace?.path);
  const showImported = useApp((s) => s.showImported);

  const [url, setUrl] = useState("");
  const [src, setSrc] = useState<Source | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [hostsToConfirm, setHostsToConfirm] = useState<string[] | null>(null);
  const [allowedHosts, setAllowedHosts] = useState<string[]>([]);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [name, setName] = useState("");
  const [makeEnvs, setMakeEnvs] = useState(true);
  const [saveCopy, setSaveCopy] = useState(true);

  const reset = () => {
    setSrc(null);
    setLoaded(null);
    setError(null);
    setHostsToConfirm(null);
    setAllowedHosts([]);
    setBusy(null);
  };
  const close = () => {
    if (busy === "import") return;
    reset();
    setUrl("");
    setOpen(false);
  };

  const process = async (source: Source, hosts: string[]) => {
    setBusy("Reading the specification…");
    setError(null);
    setHostsToConfirm(null);
    const output = await loadInWorker(
      { text: source.text, source: source.source, allowedHosts: hosts, options: { environmentsFromServers: true } },
      { token: source.token },
    );
    setBusy(null);
    if (output.status === "needsHosts") setHostsToConfirm(output.hosts);
    else if (output.status === "error") setError({ kind: "invalidInput", message: output.message });
    else {
      setLoaded(output);
      setName(output.result.plan.name);
    }
  };

  const chooseFile = async () => {
    try {
      const spec = await ipc.openapi.openFile();
      if (!spec) return;
      const s: Source = { text: spec.text, source: { kind: "file", fileName: spec.fileName }, token: spec.token, label: spec.path };
      setSrc(s);
      await process(s, []);
    } catch (err) {
      setError(toAppError(err));
    }
  };

  const loadUrl = async () => {
    setBusy("Downloading…");
    setError(null);
    try {
      const text = await ipc.openapi.fetch(url.trim());
      const s: Source = { text, source: { kind: "url", url: url.trim() }, token: null, label: url.trim() };
      setSrc(s);
      await process(s, []);
    } catch (err) {
      setBusy(null);
      setError(toAppError(err));
    }
  };

  const doImport = async () => {
    if (!loaded || !workspacePath) return;
    setBusy("import");
    setError(null);
    const plan = {
      ...loaded.result.plan,
      name: name.trim() || loaded.result.plan.name,
      environments: makeEnvs ? loaded.result.plan.environments : [],
      specCopy: saveCopy ? loaded.result.plan.specCopy : null,
    };
    try {
      const { result, workspace } = await ipc.openapi.import(workspacePath, plan);
      showImported(workspace, result.collectionPath);
      reset();
      setUrl("");
      setOpen(false);
    } catch (err) {
      setError(toAppError(err));
      setBusy(null);
    }
  };

  return (
    <Modal open={open} onClose={close} title="Import OpenAPI" className="w-[680px]">
      <div className="flex flex-col gap-4">
        {!src && (
          <>
            <p className="text-muted">
              Import an OpenAPI 3.0 or 3.1 document (YAML or JSON) as a new collection: a folder per tag and a request
              per operation. Swagger 2.0 is converted.
            </p>
            <div className="flex items-center gap-2">
              <Button variant="primary" onClick={chooseFile} disabled={busy !== null}>
                <FileUp className="size-4" /> Choose file…
              </Button>
              <span className="text-xs text-muted">Referenced files must be in the same folder or below.</span>
            </div>
            <form
              className="flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (url.trim()) void loadUrl();
              }}
            >
              <Globe className="size-4 shrink-0 text-muted" aria-hidden />
              <input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://example.com/openapi.yaml"
                aria-label="Specification URL"
                spellCheck={false}
                className="h-8 min-w-0 flex-1 rounded-md border border-line bg-surface px-2 font-mono text-xs outline-none focus:border-accent"
              />
              <Button type="submit" disabled={!url.trim() || busy !== null}>
                Load URL
              </Button>
            </form>
          </>
        )}

        {src && <p className="selectable truncate font-mono text-xs text-muted">{src.label}</p>}

        {busy && busy !== "import" && (
          <p className="flex items-center gap-2 text-muted" role="status">
            <Loader2 className="size-4 animate-spin" /> {busy}
          </p>
        )}

        {hostsToConfirm && src && (
          <Note tone="warn">
            <p>This specification references documents on other servers:</p>
            <ul className="my-1 list-disc pl-5 font-mono">
              {hostsToConfirm.map((h) => (
                <li key={h}>{h}</li>
              ))}
            </ul>
            <p>Download them to complete the import?</p>
            <div className="mt-2 flex gap-2">
              <Button
                variant="primary"
                className="h-7 text-xs"
                onClick={() => {
                  const hosts = [...allowedHosts, ...hostsToConfirm];
                  setAllowedHosts(hosts);
                  void process(src, hosts);
                }}
              >
                Download and continue
              </Button>
              <Button className="h-7 text-xs" onClick={reset}>
                Cancel
              </Button>
            </div>
          </Note>
        )}

        {error && (
          <Note tone="danger">
            <p className="selectable whitespace-pre-wrap">{error.message}</p>
          </Note>
        )}

        {loaded && <Preview loaded={loaded} />}

        {loaded && (
          <div className="flex flex-col gap-2">
            <label className="flex flex-col gap-1">
              <span className="font-medium">Collection name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} className="h-8 rounded-md border border-line bg-surface px-2 outline-none focus:border-accent" />
            </label>
            {loaded.result.plan.environments.length > 0 && (
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={makeEnvs} onChange={(e) => setMakeEnvs(e.target.checked)} className="accent-[var(--accent)]" />
                Create {loaded.result.plan.environments.length === 1 ? "an environment" : `${loaded.result.plan.environments.length} environments`} from
                the servers ({loaded.result.plan.environments.map((e) => e.name).join(", ")})
              </label>
            )}
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={saveCopy} onChange={(e) => setSaveCopy(e.target.checked)} className="accent-[var(--accent)]" />
              Save a copy of the specification in the workspace's <code className="font-mono">openapi/</code> folder
            </label>
          </div>
        )}

        <div className="flex justify-end gap-2">
          {src && !busy && (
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
              Import {loaded.result.summary.operations} request{loaded.result.summary.operations === 1 ? "" : "s"}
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

function Preview({ loaded }: { loaded: Loaded }) {
  const { summary, notes } = loaded.result;
  const [showErrors, setShowErrors] = useState(false);
  return (
    <section aria-label="Import preview" className="flex flex-col gap-2 rounded-md border border-line bg-surface p-3">
      <div>
        <h3 className="font-semibold">
          {summary.title} <span className="font-normal text-muted">{summary.version}</span>
        </h3>
        <p className="text-xs text-muted">
          OpenAPI {loaded.specVersion}
          {loaded.upgradedFrom ? ` (converted from Swagger ${loaded.upgradedFrom})` : ""} · {summary.operations} operations ·{" "}
          {summary.tags.length ? `${summary.tags.length} folder${summary.tags.length === 1 ? "" : "s"}` : "no tags"}
        </p>
      </div>
      {summary.servers.length > 0 && (
        <p className="text-xs">
          <span className="text-muted">Servers:</span> <span className="selectable font-mono">{summary.servers.join(", ")}</span>
        </p>
      )}
      {loaded.errors.length > 0 && (
        <div className="text-xs text-warn">
          <button type="button" className="flex items-center gap-1 underline" onClick={() => setShowErrors(!showErrors)} aria-expanded={showErrors}>
            <TriangleExclamationPoint className="size-3.5" />
            The specification has {loaded.errors.length} validation problem{loaded.errors.length === 1 ? "" : "s"}; the import may be incomplete.
          </button>
          {showErrors && (
            <ul className="selectable mt-1 max-h-32 list-disc overflow-auto pl-5 text-fg">
              {loaded.errors.slice(0, 50).map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {notes.length > 0 && (
        <div className="text-xs">
          <p className="text-muted">Not imported or changed:</p>
          <ul className="list-disc pl-5">
            {notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
