import { useEffect, useMemo, useState, type ReactNode } from "react";
import { FileUp, Globe, Loader2 } from "lucide-react";
import { ipc, toAppError } from "../lib/ipc";
import type { AppError } from "../lib/types";
import { methodClass } from "../lib/utils";
import { diffInWorker } from "../openapi/client";
import type { ImportPlan, PlanRequest } from "../openapi/convert";
import { matchOps, mergeRequest, type OpRef } from "../openapi/diff";
import type { SpecSource } from "../openapi/load";
import type { DiffOutput } from "../openapi/tasks";
import { isDirty, useEditors } from "../store/editors";
import { useApp } from "../store/app";
import { Button, Modal } from "./ui";

type Info = Awaited<ReturnType<typeof ipc.openapi.syncInfo>>;
type Diffed = Extract<DiffOutput, { status: "ok" }>;
type Source = { text: string; source: SpecSource; token: string | null; label: string };

interface Linked {
  path: string;
  name: string;
  method: string;
  opPath: string;
  operationId?: string;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/** Every generated request in a plan, with its folder (tag). */
function planRequests(plan: ImportPlan): (PlanRequest & { folder: string | null; method: string; path: string; operationId?: string })[] {
  const flat = [...plan.folders.flatMap((f) => f.requests.map((r) => ({ r, folder: f.name as string | null }))), ...plan.requests.map((r) => ({ r, folder: null }))];
  return flat.map(({ r, folder }) => ({ ...r, folder, method: r.openapi.method, path: r.openapi.path, ...(r.openapi.operationId ? { operationId: r.openapi.operationId } : {}) }));
}

const opLabel = (o: OpRef) => (
  <>
    <span className={`font-mono text-[10px] font-semibold ${methodClass(o.method.toUpperCase())}`}>{o.method.toUpperCase()}</span>{" "}
    <span className="font-mono">{o.path}</span> <span className="text-muted">{o.summary !== `${o.method.toUpperCase()} ${o.path}` ? `· ${o.summary}` : ""}</span>
  </>
);

/** Compares a collection's saved spec with a new version and applies reviewed changes (plan §7.5). */
export function SpecSyncDialog() {
  const collection = useApp((s) => s.specSync);
  const setCollection = useApp((s) => s.setSpecSync);
  const workspacePath = useApp((s) => s.workspace?.path);
  const refreshFromDisk = useApp((s) => s.refreshFromDisk);

  const [info, setInfo] = useState<Info | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [url, setUrl] = useState("");
  const [src, setSrc] = useState<Source | null>(null);
  const [hosts, setHosts] = useState<string[] | null>(null);
  const [diffed, setDiffed] = useState<Diffed | null>(null);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [done, setDone] = useState<{ summary: string; conflicts: string[] } | null>(null);

  useEffect(() => {
    if (!collection || !workspacePath) return;
    setInfo(null);
    setError(null);
    setDiffed(null);
    setDone(null);
    setSrc(null);
    ipc.openapi
      .syncInfo(workspacePath, collection)
      .then((i) => {
        setInfo(i);
        setUrl(i.openapi && typeof i.openapi.source === "object" && i.openapi.source ? str((i.openapi.source as Record<string, unknown>).url) : "");
      })
      .catch((e) => setError(toAppError(e)));
  }, [collection, workspacePath]);

  const close = () => {
    if (busy === "apply") return;
    setCollection(null);
    setInfo(null);
    setDiffed(null);
    setDone(null);
    setHosts(null);
    setBusy(null);
  };

  // Requests in the collection linked to old-spec operations.
  const review = useMemo(() => {
    if (!diffed || !info) return null;
    const linked: Linked[] = info.requests
      .filter((r) => r.openapi && str(r.openapi.method) && str(r.openapi.path))
      .map((r) => ({
        path: r.path,
        name: r.name,
        method: str(r.openapi!.method),
        opPath: str(r.openapi!.path),
        ...(str(r.openapi!.operationId) ? { operationId: str(r.openapi!.operationId) } : {}),
      }));
    const asOp = (l: Linked) => ({ method: l.method, path: l.opPath, ...(l.operationId ? { operationId: l.operationId } : {}), l });
    const requestFor = (op: OpRef): Linked | undefined => matchOps([op], linked.map(asOp)).pairs[0]?.[1].l;
    const changed = diffed.diff.changed.map((c) => ({ ...c, request: requestFor(c.old) }));
    const removed = diffed.diff.removed.map((o) => ({ op: o, request: requestFor(o) })).filter((x) => x.request);
    return { changed: changed.filter((c) => c.request), orphaned: changed.filter((c) => !c.request).length, removed };
  }, [diffed, info]);

  const keyOf = (kind: string, o: OpRef) => `${kind}:${o.method}:${o.path}:${o.operationId ?? ""}`;

  const runDiff = async (s: Source, allowed: string[]) => {
    if (!info?.specCopy) return;
    setBusy("Comparing…");
    setError(null);
    setHosts(null);
    const oldName = str(info.openapi?.copy).split("/").pop() || "previous.yaml";
    const out = await diffInWorker(
      { oldText: info.specCopy, oldFileName: oldName, next: { text: s.text, source: s.source, allowedHosts: allowed, options: { environmentsFromServers: false } } },
      { token: s.token },
    );
    setBusy(null);
    if (out.status === "needsHosts") setHosts(out.hosts);
    else if (out.status === "error") setError({ kind: "invalidInput", message: out.message });
    else {
      setDiffed(out);
      const sel: Record<string, boolean> = {};
      for (const c of out.diff.changed) sel[keyOf("changed", c.new)] = true;
      for (const a of out.diff.added) sel[keyOf("added", a)] = true;
      for (const r of out.diff.removed) sel[keyOf("removed", r)] = false;
      setSelected(sel);
    }
  };

  const fromUrl = async () => {
    setBusy("Downloading…");
    setError(null);
    try {
      const text = await ipc.openapi.fetch(url.trim());
      const s: Source = { text, source: { kind: "url", url: url.trim() }, token: null, label: url.trim() };
      setSrc(s);
      await runDiff(s, []);
    } catch (e) {
      setBusy(null);
      setError(toAppError(e));
    }
  };

  const fromFile = async () => {
    setError(null);
    try {
      const spec = await ipc.openapi.openFile();
      if (!spec) return;
      const s: Source = { text: spec.text, source: { kind: "file", fileName: spec.fileName }, token: spec.token, label: spec.path };
      setSrc(s);
      await runDiff(s, []);
    } catch (e) {
      setBusy(null);
      setError(toAppError(e));
    }
  };

  const apply = async () => {
    if (!diffed || !review || !workspacePath || !collection) return;
    setBusy("apply");
    setError(null);
    const conflicts: string[] = [];
    const oldGens = planRequests(diffed.oldPlan);
    const newGens = planRequests(diffed.newPlan);
    const find = (gens: typeof oldGens, op: OpRef) => matchOps([op], gens).pairs[0]?.[1];
    const editors = useEditors.getState().editors;
    let updated = 0;
    let removed = 0;
    const requestMeta: { path: string; openapi: unknown }[] = [];
    const add: { folder: string | null; request: PlanRequest }[] = [];
    try {
      for (const c of review.changed) {
        if (!selected[keyOf("changed", c.new)] || !c.request) continue;
        const oldGen = find(oldGens, c.old);
        const newGen = find(newGens, c.new);
        if (!oldGen || !newGen) continue;
        if (isDirty(editors[c.request.path])) {
          conflicts.push(`${c.request.name}: not updated because it has unsaved changes. Save or discard them, then check again.`);
          continue;
        }
        const current = await ipc.readRequest(workspacePath, c.request.path);
        const merged = mergeRequest(current, oldGen, newGen);
        if (merged.changed) {
          await ipc.saveRequest(workspacePath, c.request.path, merged.doc);
          updated++;
        }
        conflicts.push(...merged.conflicts.map((m) => `${c.request!.name}: ${m}`));
        requestMeta.push({ path: c.request.path, openapi: newGen.openapi });
      }
      for (const a of diffed.diff.added) {
        if (!selected[keyOf("added", a)]) continue;
        const gen = find(newGens, a);
        if (gen) {
          const { folder, method: _m, path: _p, operationId: _o, ...request } = gen;
          add.push({ folder, request: { ...request, method: gen.method.toUpperCase() } });
        }
      }
      for (const r of review.removed) {
        if (!selected[keyOf("removed", r.op)] || !r.request) continue;
        await ipc.deleteItem(workspacePath, r.request.path);
        removed++;
      }
      await ipc.openapi.syncApply(workspacePath, collection, {
        add,
        requestMeta,
        openapi: { ...(info?.openapi ?? {}), ...diffed.newPlan.openapi, copy: info?.openapi?.copy },
        specCopy: diffed.newPlan.specCopy,
      });
      await refreshFromDisk();
      setDone({
        summary: `Updated ${updated} request${updated === 1 ? "" : "s"}, added ${add.length}, moved ${removed} to the trash. The saved spec copy and version were updated.`,
        conflicts,
      });
      setBusy(null);
    } catch (e) {
      setError(toAppError(e));
      setBusy(null);
    }
  };

  const toggle = (k: string) => setSelected((s) => ({ ...s, [k]: !s[k] }));
  const count = Object.values(selected).filter(Boolean).length;
  const version = str(info?.openapi?.version);

  return (
    <Modal open={collection !== null} onClose={close} title={`Check OpenAPI spec for changes${info ? `: ${info.name}` : ""}`} className="w-[760px]">
      <div className="flex max-h-[70vh] flex-col gap-3 overflow-auto">
        {!info && !error && (
          <p className="flex items-center gap-2 text-muted" role="status">
            <Loader2 className="size-4 animate-spin" /> Loading…
          </p>
        )}
        {info && !info.openapi && <Note tone="warn">This collection wasn't imported from an OpenAPI spec, so there's nothing to compare. Import the spec instead.</Note>}
        {info?.openapi && !info.specCopy && (
          <Note tone="warn">
            No copy of the spec this collection was imported from was saved, so changes can't be compared. Re-import the spec (keeping “Save a copy”) to enable checks.
          </Note>
        )}

        {info?.openapi && info.specCopy && !diffed && !done && (
          <>
            <p className="text-muted">
              Imported from {str((info.openapi.source as Record<string, unknown> | undefined)?.file) || str((info.openapi.source as Record<string, unknown> | undefined)?.url) || "a spec"}
              {version ? `, version ${version}` : ""}. Load the new version to see what changed. Nothing is changed until you apply.
            </p>
            <div className="flex items-center gap-2">
              <Globe className="size-4 shrink-0 text-muted" aria-hidden />
              <input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://example.com/openapi.yaml"
                aria-label="New spec URL"
                spellCheck={false}
                className="h-8 min-w-0 flex-1 rounded-md border border-line bg-surface px-2 font-mono text-xs outline-none focus:border-accent"
              />
              <Button onClick={fromUrl} disabled={!url.trim() || busy !== null}>
                Load URL
              </Button>
              <Button onClick={fromFile} disabled={busy !== null}>
                <FileUp className="size-4" /> Choose file…
              </Button>
            </div>
          </>
        )}

        {busy && busy !== "apply" && (
          <p className="flex items-center gap-2 text-muted" role="status">
            <Loader2 className="size-4 animate-spin" /> {busy}
          </p>
        )}
        {hosts && src && (
          <Note tone="warn">
            <p>The new spec references documents on other servers: {hosts.join(", ")}. Download them?</p>
            <Button className="mt-2 h-7 text-xs" variant="primary" onClick={() => void runDiff(src, hosts)}>
              Download and compare
            </Button>
          </Note>
        )}
        {error && (
          <Note tone="danger">
            <p className="selectable whitespace-pre-wrap">{error.message}</p>
          </Note>
        )}

        {diffed && review && !done && (
          <section aria-label="Spec changes" className="flex flex-col gap-3">
            <p className="selectable truncate font-mono text-xs text-muted">{src?.label}</p>
            {diffed.diff.general.length > 0 && (
              <ul className="list-disc pl-5 text-xs">
                {diffed.diff.general.map((g) => (
                  <li key={g}>{g}</li>
                ))}
              </ul>
            )}
            {diffed.errors.length > 0 && (
              <Note tone="danger">
                <p className="font-medium">The new spec has {diffed.errors.length} validation error{diffed.errors.length === 1 ? "" : "s"}:</p>
                <ul className="selectable max-h-24 list-disc overflow-auto pl-5">
                  {diffed.errors.slice(0, 50).map((e) => (
                    <li key={e}>{e}</li>
                  ))}
                </ul>
              </Note>
            )}
            {diffed.warnings.length > 0 && (
              <Note tone="warn">
                <p className="font-medium">Warnings (not imported or changed):</p>
                <ul className="list-disc pl-5">
                  {diffed.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </Note>
            )}

            {review.changed.length + diffed.diff.added.length + review.removed.length === 0 ? (
              <p role="status">No changes affect this collection's requests.</p>
            ) : (
              <>
                <Group title={`Changed (${review.changed.length})`} hint="Fields you've edited are kept; only fields still matching the old spec are updated.">
                  {review.changed.map((c) => (
                    <Row key={keyOf("changed", c.new)} checked={!!selected[keyOf("changed", c.new)]} onChange={() => toggle(keyOf("changed", c.new))} label={opLabel(c.new)}>
                      <p className="text-muted">Request: {c.request!.name}</p>
                      <ul className="list-disc pl-5">
                        {c.changes.map((x) => (
                          <li key={x}>{x}</li>
                        ))}
                      </ul>
                    </Row>
                  ))}
                </Group>
                <Group title={`New operations (${diffed.diff.added.length})`} hint="Added as new requests, in a folder named after the operation's tag.">
                  {diffed.diff.added.map((a) => (
                    <Row key={keyOf("added", a)} checked={!!selected[keyOf("added", a)]} onChange={() => toggle(keyOf("added", a))} label={opLabel(a)}>
                      <p className="text-muted">{a.tag ? `Folder: ${a.tag}` : "Collection root"}</p>
                    </Row>
                  ))}
                </Group>
                <Group title={`Removed operations (${review.removed.length})`} hint="Checked requests are moved to the trash.">
                  {review.removed.map((r) => (
                    <Row key={keyOf("removed", r.op)} checked={!!selected[keyOf("removed", r.op)]} onChange={() => toggle(keyOf("removed", r.op))} label={opLabel(r.op)}>
                      <p className="text-muted">Request: {r.request!.name}</p>
                    </Row>
                  ))}
                </Group>
              </>
            )}
            <p className="text-xs text-muted">
              {diffed.diff.unchanged} unchanged operation{diffed.diff.unchanged === 1 ? "" : "s"}
              {review.orphaned ? ` · ${review.orphaned} changed operation${review.orphaned === 1 ? " has" : "s have"} no request in this collection (skipped)` : ""}. Scripts, tests and
              request settings are never changed.
            </p>
          </section>
        )}

        {done && (
          <section aria-label="Sync result" className="flex flex-col gap-2">
            <p role="status">{done.summary}</p>
            {done.conflicts.length > 0 && (
              <div className="text-xs">
                <p className="text-muted">Kept as you had them:</p>
                <ul className="selectable list-disc pl-5">
                  {done.conflicts.map((c) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        )}
      </div>
      <div className="mt-3 flex justify-end gap-2">
        {diffed && !done && (
          <Button onClick={() => setDiffed(null)} className="mr-auto" disabled={busy !== null}>
            Load another version
          </Button>
        )}
        <Button onClick={close} disabled={busy === "apply"}>
          {done ? "Done" : "Cancel"}
        </Button>
        {diffed && !done && (
          <Button variant="primary" onClick={apply} disabled={busy !== null}>
            {busy === "apply" && <Loader2 className="size-3.5 animate-spin" />}
            {count ? `Apply ${count} change${count === 1 ? "" : "s"}` : "Update spec version only"}
          </Button>
        )}
      </div>
    </Modal>
  );
}

function Group({ title, hint, children }: { title: string; hint: string; children: ReactNode[] }) {
  if (!children.length) return null;
  return (
    <div className="flex flex-col gap-1">
      <h3 className="font-semibold">{title}</h3>
      <p className="text-xs text-muted">{hint}</p>
      <ul className="flex flex-col gap-1">{children}</ul>
    </div>
  );
}

function Row({ checked, onChange, label, children }: { checked: boolean; onChange: () => void; label: ReactNode; children: ReactNode }) {
  return (
    <li className="rounded-md border border-line bg-surface p-2 text-xs">
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={checked} onChange={onChange} className="accent-[var(--accent)]" />
        <span>{label}</span>
      </label>
      <div className="mt-1 pl-6">{children}</div>
    </li>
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
