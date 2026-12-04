import { useEffect, useState, type ReactNode } from "react";
import { Check, Eye, EyeOff, Loader2, Lock, LockOpen, Save, Trash2, TriangleExclamationPoint } from "lucide-react";
import { headerNameSuggestions, headerValueSuggestions } from "../lib/headers";
import { ipc, toAppError } from "../lib/ipc";
import type { ContainerDoc, WorkspaceDoc } from "../lib/types";
import { cn, shortcutLabel } from "../lib/utils";
import { selectTrusted, selectedEnvironment, useApp, nodeForPath, type Tab } from "../store/app";
import { isDocDirty, useDocs, type DocEditor, type EnvDraft, type EnvRow } from "../store/docs";
import { AuthEditor } from "./AuthEditor";
import { KeyValueTable } from "./KeyValueTable";
import { VariablesTable, variableProblems } from "./VariablesTable";
import { Button, IconButton } from "./ui";

/** Loads the doc for a tab and renders loading/error states. */
function useDocTab(tab: Tab): DocEditor | undefined {
  const workspacePath = useApp((s) => s.workspace?.path);
  const open = useDocs((s) => s.open);
  const doc = useDocs((s) => s.docs[tab.key]);
  useEffect(() => {
    if (workspacePath && (tab.kind === "container" || tab.kind === "environment" || tab.kind === "workspace")) {
      void open(tab.kind, workspacePath, tab.path);
    }
  }, [workspacePath, tab.kind, tab.path, open]);
  return doc;
}

function Shell({
  tab,
  doc,
  title,
  subtitle,
  problem,
  actions,
  children,
}: {
  tab: Tab;
  doc: DocEditor | undefined;
  title: string;
  subtitle?: string;
  problem?: string | null;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const saveTab = useApp((s) => s.saveTab);
  if (!doc || doc.status === "loading") return <div className="p-4 text-muted">Loading…</div>;
  if (doc.status === "error") {
    return (
      <div className="p-4" role="alert">
        <h2 className="font-semibold text-danger">Could not open this</h2>
        <p className="selectable mt-1">{doc.loadError?.message}</p>
      </div>
    );
  }
  const dirty = isDocDirty(doc);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-3 border-b border-line bg-surface px-4 py-2.5">
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm font-semibold">{title}</h1>
          {subtitle && <p className="truncate text-xs text-muted">{subtitle}</p>}
        </div>
        {actions}
        <Button
          variant={dirty ? "primary" : "secondary"}
          onClick={() => saveTab(tab.key)}
          disabled={!dirty || doc.saving || !!problem}
          title={`Save (${shortcutLabel("Mod+S")})`}
        >
          {doc.saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
          {dirty ? "Save" : "Saved"}
        </Button>
      </div>
      {(problem || doc.saveError) && (
        <p role="alert" className="flex shrink-0 items-center gap-1.5 border-b border-line bg-surface px-4 py-1.5 text-xs text-danger">
          <TriangleExclamationPoint className="size-3.5 shrink-0" />
          <span className="selectable">{problem ?? `Could not save: ${doc.saveError?.message}`}</span>
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="flex max-w-4xl flex-col gap-6 p-4">{children}</div>
      </div>
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h2 className="font-semibold">{label}</h2>
      {hint && <p className="-mt-1 text-xs text-muted">{hint}</p>}
      {children}
    </section>
  );
}

const inputClass = "h-8 rounded-md border border-line bg-surface px-2 outline-none focus:border-accent";

// --- Collections and folders ---------------------------------------------------------

export function ContainerEditor({ tab }: { tab: Tab }) {
  const doc = useDocTab(tab);
  const update = useDocs((s) => s.update);
  const node = useApp((s) => nodeForPath(s.workspace, tab.path));
  const draft = doc?.draft as ContainerDoc | null;
  const set = (recipe: (d: ContainerDoc) => ContainerDoc) => update<ContainerDoc>(tab.key, recipe);
  const kind = node?.kind === "folder" ? "folder" : "collection";

  return (
    <Shell
      tab={tab}
      doc={doc}
      title={`${kind === "folder" ? "Folder" : "Collection"} settings`}
      subtitle={tab.path ?? undefined}
      problem={draft && (!draft.name.trim() ? "Name cannot be empty." : variableProblems(draft.variables.map((v) => v.name)))}
    >
      {draft && (
        <>
          <Field label="Name" hint="Renaming also renames the folder on disk; IDs stay the same.">
            <input value={draft.name} onChange={(e) => set((d) => ({ ...d, name: e.target.value }))} className={cn(inputClass, "max-w-md")} aria-label="Name" />
          </Field>
          <Field label="Description">
            <textarea
              value={draft.description}
              rows={3}
              onChange={(e) => set((d) => ({ ...d, description: e.target.value }))}
              className="selectable rounded-md border border-line bg-surface p-2 outline-none focus:border-accent"
              aria-label="Description"
            />
          </Field>
          <Field
            label="Headers"
            hint={`Sent with every request in this ${kind}. A folder or request can replace a header by defining one with the same name.`}
          >
            <KeyValueTable
              label="Inherited headers"
              keyPlaceholder="Header"
              keySuggestions={headerNameSuggestions()}
              valueSuggestions={headerValueSuggestions}
              rows={draft.headers}
              onChange={(headers) => set((d) => ({ ...d, headers }))}
            />
          </Field>
          <Field
            label="Authentication"
            hint={`Used by every request in this ${kind} that is set to inherit.`}
          >
            <AuthEditor auth={draft.auth} owner={kind} onChange={(auth) => set((d) => ({ ...d, auth }))} />
          </Field>
          <Field
            label="Variables"
            hint={
              kind === "collection"
                ? "Override workspace variables; overridden by the environment, folders and requests."
                : "Override the collection and environment; overridden by inner folders and requests."
            }
          >
            <VariablesTable label="Variables" variables={draft.variables} onChange={(variables) => set((d) => ({ ...d, variables }))} />
          </Field>
        </>
      )}
    </Shell>
  );
}

// --- Workspace settings ------------------------------------------------------------------

export function WorkspaceSettingsEditor({ tab }: { tab: Tab }) {
  const doc = useDocTab(tab);
  const update = useDocs((s) => s.update);
  const draft = doc?.draft as WorkspaceDoc | null;
  const set = (recipe: (d: WorkspaceDoc) => WorkspaceDoc) => update<WorkspaceDoc>(tab.key, recipe);

  return (
    <Shell
      tab={tab}
      doc={doc}
      title="Workspace settings"
      subtitle="Stored in api-client.json and shared through Git."
      problem={draft && (!draft.name.trim() ? "Name cannot be empty." : variableProblems(draft.variables.map((v) => v.name)))}
    >
      {draft && (
        <>
          <Field label="Name">
            <input value={draft.name} onChange={(e) => set((d) => ({ ...d, name: e.target.value }))} className={cn(inputClass, "max-w-md")} aria-label="Name" />
          </Field>
          <Field label="Description">
            <textarea
              value={draft.description}
              rows={3}
              onChange={(e) => set((d) => ({ ...d, description: e.target.value }))}
              className="selectable rounded-md border border-line bg-surface p-2 outline-none focus:border-accent"
              aria-label="Description"
            />
          </Field>
          <Field label="Workspace variables" hint="Available to every request. Lowest precedence: anything more specific overrides them.">
            <VariablesTable label="Workspace variables" variables={draft.variables} onChange={(variables) => set((d) => ({ ...d, variables }))} />
          </Field>
          <section className="rounded-md border border-line bg-surface p-3 text-xs text-muted">
            <h2 className="mb-1 font-semibold text-fg">Variable precedence</h2>
            <p>
              Lowest to highest: workspace → collection → environment → folders (outer to inner) → request → data file
              row (collection runner) → runtime variables set by scripts. A later level replaces a variable of the same
              name.
            </p>
          </section>
          <ScriptTrust />
        </>
      )}
    </Shell>
  );
}

/** Whether this workspace's scripts may run on this computer (a local setting). */
function ScriptTrust() {
  const trusted = useApp(selectTrusted);
  const setTrust = useApp((s) => s.setTrust);
  return (
    <section aria-label="Scripts" className="rounded-md border border-line bg-surface p-3 text-xs">
      <h2 className="mb-1 font-semibold">Scripts</h2>
      <p className="text-muted">
        {trusted
          ? "Scripts in this workspace run when you send requests and run collections on this computer."
          : "Scripts in this workspace don't run on this computer. Trust the workspace once you've reviewed its scripts."}{" "}
        This setting is not shared through Git.
      </p>
      <Button className="mt-2 h-7 text-xs" onClick={() => void setTrust(!trusted)}>
        {trusted ? "Stop trusting scripts" : "Trust workspace…"}
      </Button>
    </section>
  );
}

// --- Environments ---------------------------------------------------------------------

const blankRow = (): EnvRow => ({
  name: "",
  originalName: null,
  value: "",
  localValue: null,
  secret: false,
  enabled: true,
  hasSecretValue: false,
  secretInFile: false,
  secretInput: null,
  clearSecret: false,
});

export function EnvironmentEditor({ tab }: { tab: Tab }) {
  const doc = useDocTab(tab);
  const update = useDocs((s) => s.update);
  const saveTab = useApp((s) => s.saveTab);
  const inUse = useApp((s) => selectedEnvironment(s)?.path === tab.path);
  const selectEnvironment = useApp((s) => s.selectEnvironment);
  const draft = doc?.draft as EnvDraft | null;
  const set = (recipe: (d: EnvDraft) => EnvDraft) => update<EnvDraft>(tab.key, recipe);
  const setRow = (i: number, change: Partial<EnvRow>) =>
    set((d) => {
      const variables = [...d.variables];
      if (i === variables.length) variables.push({ ...blankRow(), ...change });
      else variables[i] = { ...variables[i], ...change };
      return { ...d, variables };
    });
  const leaked = draft?.variables.filter((v) => v.secret && v.secretInFile).length ?? 0;
  const localFile = tab.path?.replace(/\.json$/, ".local.json");

  return (
    <Shell
      tab={tab}
      doc={doc}
      title={draft?.name || "Environment"}
      subtitle={tab.path ?? undefined}
      problem={draft && (!draft.name.trim() ? "Name cannot be empty." : variableProblems(draft.variables.map((v) => v.name)))}
      actions={
        inUse ? (
          <span className="flex items-center gap-1 text-xs text-ok">
            <Check className="size-3.5" /> In use
          </span>
        ) : (
          <Button onClick={() => tab.path && selectEnvironment(tab.path)}>Use this environment</Button>
        )
      }
    >
      {draft && (
        <>
          {draft.storage === "session" && (
            <Banner tone="warn">
              No credential store is available on this computer, so secret values are kept only until the app quits.
              They are never written to disk.
            </Banner>
          )}
          {leaked > 0 && (
            <Banner tone="danger">
              {leaked === 1 ? "1 secret value is" : `${leaked} secret values are`} stored in the committed file{" "}
              <code className="font-mono">{tab.path}</code>.{" "}
              <button type="button" className="font-semibold underline" onClick={() => saveTab(tab.key)}>
                Move to the credential store
              </button>{" "}
              (removes the value from the file; it may still be in Git history).
            </Banner>
          )}
          <Field label="Name">
            <input value={draft.name} onChange={(e) => set((d) => ({ ...d, name: e.target.value }))} className={cn(inputClass, "max-w-md")} aria-label="Environment name" />
          </Field>
          <Field
            label="Variables"
            hint={`Shared values are committed to Git. Local overrides apply only to you and are saved in ${localFile}, which is gitignored. Secret values are stored in your OS credential store, never in the workspace.`}
          >
            <EnvTable tab={tab} rows={draft.variables} setRow={setRow} remove={(i) => set((d) => ({ ...d, variables: d.variables.filter((_, j) => j !== i) }))} />
          </Field>
        </>
      )}
    </Shell>
  );
}

function Banner({ tone, children }: { tone: "warn" | "danger"; children: ReactNode }) {
  return (
    <div
      role="note"
      className={cn(
        "flex items-start gap-2 rounded-md border p-2.5 text-xs",
        tone === "warn" ? "border-warn/40 bg-warn/10" : "border-danger/40 bg-danger/10",
      )}
    >
      <TriangleExclamationPoint className={cn("mt-px size-3.5 shrink-0", tone === "warn" ? "text-warn" : "text-danger")} />
      <p>{children}</p>
    </div>
  );
}

const cellInput =
  "h-7 w-full min-w-0 rounded border border-transparent bg-transparent px-1.5 font-mono text-[12px] outline-none hover:border-line focus:border-accent focus:bg-surface disabled:opacity-50";

function EnvTable({
  tab,
  rows,
  setRow,
  remove,
}: {
  tab: Tab;
  rows: EnvRow[];
  setRow: (i: number, change: Partial<EnvRow>) => void;
  remove: (i: number) => void;
}) {
  const display = [...rows, blankRow()];
  return (
    <table className="w-full table-fixed border-collapse text-left" aria-label="Environment variables">
      <thead>
        <tr className="text-[11px] text-muted">
          <th className="w-7" aria-label="Enabled" />
          <th className="w-[24%] px-1.5 py-1 font-medium">Variable</th>
          <th className="px-1.5 py-1 font-medium">Shared value</th>
          <th className="w-[26%] px-1.5 py-1 font-medium">Local override</th>
          <th className="w-9 px-1 py-1 text-center font-medium" title="Secret">
            <Lock className="mx-auto size-3" aria-label="Secret" />
          </th>
          <th className="w-8" aria-label="Actions" />
        </tr>
      </thead>
      <tbody>
        {display.map((row, i) => {
          const ghost = i === rows.length;
          return (
            <tr key={i} className={cn("group border-t border-line align-middle", !row.enabled && !ghost && "opacity-55")}>
              <td className="text-center">
                {!ghost && (
                  <input
                    type="checkbox"
                    checked={row.enabled}
                    aria-label={`Enable ${row.name || "variable"}`}
                    onChange={(e) => setRow(i, { enabled: e.target.checked })}
                    className="accent-[var(--accent)]"
                  />
                )}
              </td>
              <td className="py-0.5 pr-1">
                <input
                  value={row.name}
                  placeholder={ghost ? "Add variable" : "Variable"}
                  aria-label={`Variable name ${i + 1}`}
                  spellCheck={false}
                  onChange={(e) => setRow(i, { name: e.target.value })}
                  className={cellInput}
                />
              </td>
              <td className="py-0.5 pr-1">
                {row.secret ? (
                  <SecretCell tab={tab} row={row} onChange={(change) => setRow(i, change)} />
                ) : (
                  <input
                    value={row.value}
                    aria-label={`Shared value ${i + 1}`}
                    spellCheck={false}
                    onChange={(e) => setRow(i, { value: e.target.value })}
                    className={cellInput}
                  />
                )}
              </td>
              <td className="py-0.5 pr-1">
                {row.secret ? (
                  <span className="px-1.5 text-xs text-muted">Secrets are always local</span>
                ) : (
                  <input
                    value={row.localValue ?? ""}
                    placeholder={ghost ? "" : "—"}
                    aria-label={`Local override ${i + 1}`}
                    spellCheck={false}
                    disabled={ghost}
                    onChange={(e) => setRow(i, { localValue: e.target.value === "" ? null : e.target.value })}
                    className={cellInput}
                  />
                )}
              </td>
              <td className="text-center">
                {!ghost && (
                  <IconButton
                    label={row.secret ? `Make ${row.name} a plain variable` : `Make ${row.name} secret`}
                    aria-pressed={row.secret}
                    onClick={() =>
                      setRow(
                        i,
                        row.secret
                          ? { secret: false, secretInput: null, clearSecret: false }
                          : // The plain value becomes the secret value, then leaves the shared file.
                            { secret: true, secretInput: row.value || null, value: "", localValue: null },
                      )
                    }
                    className={cn("size-6", row.secret && "text-accent")}
                  >
                    {row.secret ? <Lock className="size-3.5" /> : <LockOpen className="size-3.5" />}
                  </IconButton>
                )}
              </td>
              <td className="text-center">
                {!ghost && (
                  <IconButton
                    label={`Remove ${row.name || "variable"}`}
                    onClick={() => remove(i)}
                    className="size-6 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
                  >
                    <Trash2 className="size-3.5" />
                  </IconButton>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/**
 * Password field for a secret value. A stored value is fetched only when the
 * user clicks "show", and is kept in this component (not the draft), so
 * looking at a secret never marks the environment as changed.
 */
function SecretCell({ tab, row, onChange }: { tab: Tab; row: EnvRow; onChange: (change: Partial<EnvRow>) => void }) {
  const workspacePath = useApp((s) => s.workspace?.path);
  const showError = useApp((s) => s.showError);
  const [visible, setVisible] = useState(false);
  const [storedValue, setStoredValue] = useState<string | null>(null);
  const stored = row.hasSecretValue && !row.clearSecret;
  const value = row.secretInput ?? (visible && stored ? (storedValue ?? "") : "");

  const toggle = async () => {
    if (visible) {
      setVisible(false);
      setStoredValue(null);
      return;
    }
    if (stored && row.secretInput === null && row.originalName && workspacePath && tab.path) {
      try {
        setStoredValue((await ipc.revealSecret(workspacePath, tab.path, row.originalName)) ?? "");
      } catch (err) {
        showError(toAppError(err));
        return;
      }
    }
    setVisible(true);
  };

  return (
    <div className="flex items-center gap-0.5">
      <input
        type={visible ? "text" : "password"}
        value={value}
        placeholder={stored ? "•••••• (stored)" : "Not set"}
        aria-label={`Secret value for ${row.name || "variable"}`}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => onChange({ secretInput: e.target.value, clearSecret: false })}
        className={cellInput}
      />
      <IconButton label={visible ? "Hide value" : "Show value"} onClick={toggle} className="size-6 shrink-0">
        {visible ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
      </IconButton>
      {(stored || row.secretInput !== null) && (
        <IconButton
          label="Clear secret value"
          onClick={() => {
            setStoredValue(null);
            onChange({ secretInput: null, clearSecret: true });
          }}
          className="size-6 shrink-0"
        >
          <Trash2 className="size-3.5" />
        </IconButton>
      )}
    </div>
  );
}
