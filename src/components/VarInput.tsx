import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  Braces,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Folder,
  Globe,
  Layers,
  Loader2,
  Package,
  Pencil,
  Table2,
  TriangleExclamationPoint,
  Zap,
} from "lucide-react";
import { isEnabled, tokenizeVariables } from "../lib/http";
import { ipc, toAppError } from "../lib/ipc";
import type { EnvSummary, EnvVariableView, VariableInfo } from "../lib/types";
import { cn } from "../lib/utils";
import { useApp } from "../store/app";
import { editEnvironmentVariable } from "../store/envEdit";
import { useEditors } from "../store/editors";
import { Button, IconButton } from "./ui";

// --- Scope ---------------------------------------------------------------------

/** What `{{name}}` references in a request editor resolve to. */
export interface VariableScope {
  /** Null until the request has been inspected (nothing is flagged as undefined yet). */
  variables: VariableInfo[] | null;
  /** The request tab, for editing its own variables. */
  tabKey: string;
  environment: EnvSummary | null;
}

const VariableScopeContext = createContext<VariableScope | null>(null);

export function VariableScopeProvider({ value, children }: { value: VariableScope; children: ReactNode }) {
  return <VariableScopeContext.Provider value={value}>{children}</VariableScopeContext.Provider>;
}

const OPEN_DELAY = 250;
const CLOSE_DELAY = 150;

// --- Input ---------------------------------------------------------------------

type VarInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "value"> & {
  value: string;
  /** Layout classes for the wrapper (the input fills it). */
  containerClassName?: string;
};

/**
 * A text input that highlights `{{variable}}` references and, inside a
 * request editor, shows where a variable's value comes from when hovered,
 * with a way to change it in place.
 *
 * The highlights are drawn by a mirror of the text laid over the input with
 * transparent text, so typing, selection and the caret stay native.
 */
export function VarInput({ value, className, containerClassName, ...props }: VarInputProps) {
  const scope = useContext(VariableScopeContext);
  const inputRef = useRef<HTMLInputElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState<{ name: string; anchor: DOMRect } | null>(null);
  const timers = useRef<{ open?: number; close?: number }>({});
  const pending = useRef<string | null>(null);
  const pinned = useRef(false);

  const tokens = useMemo(() => (scope ? tokenizeVariables(value) : []), [scope, value]);
  const hasVars = tokens.some((t) => t.name);
  const known = useMemo(
    () => (scope?.variables ? new Set(scope.variables.map((v) => v.name)) : null),
    [scope?.variables],
  );

  const syncScroll = () => {
    const input = inputRef.current;
    if (input && textRef.current) textRef.current.style.transform = `translateX(${-input.scrollLeft}px)`;
  };
  useLayoutEffect(syncScroll, [value]);

  const clearTimers = () => {
    window.clearTimeout(timers.current.open);
    window.clearTimeout(timers.current.close);
    timers.current = {};
  };
  useEffect(() => clearTimers, []);

  const close = () => {
    clearTimers();
    pending.current = null;
    pinned.current = false;
    setOpen(null);
  };
  const scheduleClose = () => {
    window.clearTimeout(timers.current.open);
    pending.current = null;
    if (pinned.current || timers.current.close !== undefined) return;
    timers.current.close = window.setTimeout(close, CLOSE_DELAY);
  };
  const keepOpen = () => {
    window.clearTimeout(timers.current.close);
    timers.current.close = undefined;
  };

  const tokenAt = (x: number, y: number) => {
    for (const el of mirrorRef.current?.querySelectorAll<HTMLElement>("[data-var]") ?? []) {
      const r = el.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return { name: el.dataset.var!, rect: r };
    }
    return null;
  };

  const onMouseMove = (e: MouseEvent) => {
    if (!scope || !hasVars) return;
    const hit = tokenAt(e.clientX, e.clientY);
    if (!hit) return scheduleClose();
    if (open?.name === hit.name) return keepOpen();
    if (pending.current === hit.name) return;
    window.clearTimeout(timers.current.open);
    pending.current = hit.name;
    timers.current.open = window.setTimeout(() => {
      pending.current = null;
      keepOpen();
      pinned.current = false;
      setOpen({ name: hit.name, anchor: hit.rect });
    }, open ? 0 : OPEN_DELAY);
  };

  const input = (
    <input
      ref={inputRef}
      value={value}
      className={cn(className, "w-full")}
      {...props}
      onScroll={(e) => {
        syncScroll();
        props.onScroll?.(e);
      }}
      onSelect={(e) => {
        syncScroll();
        props.onSelect?.(e);
      }}
      onKeyUp={(e) => {
        syncScroll();
        props.onKeyUp?.(e);
      }}
      onMouseMove={(e) => {
        onMouseMove(e);
        props.onMouseMove?.(e);
      }}
      onMouseLeave={(e) => {
        if (open || pending.current) scheduleClose();
        props.onMouseLeave?.(e);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.preventDefault();
          e.stopPropagation();
          close();
          return;
        }
        props.onKeyDown?.(e);
      }}
    />
  );

  return (
    <div className={cn("relative min-w-0", containerClassName ?? "w-full")}>
      {input}
      {hasVars && (
        <div
          ref={mirrorRef}
          aria-hidden
          data-testid="var-mirror"
          className={cn(
            className,
            "pointer-events-none absolute inset-0 flex w-full select-none items-center overflow-hidden whitespace-pre",
            "border-transparent bg-transparent text-transparent shadow-none hover:border-transparent focus:border-transparent focus:bg-transparent",
          )}
        >
          <span ref={textRef} className="shrink-0">
            {tokens.map((t, i) =>
              t.name ? (
                <span
                  key={i}
                  data-var={t.name}
                  className={cn(
                    "rounded-[3px] ring-1 ring-inset",
                    known && !known.has(t.name) ? "bg-warn/15 ring-warn/50" : "bg-accent/15 ring-accent/40",
                  )}
                >
                  {t.text}
                </span>
              ) : (
                <span key={i}>{t.text}</span>
              ),
            )}
          </span>
        </div>
      )}
      {open && scope && (
        <VarPopover
          name={open.name}
          anchor={open.anchor}
          scope={scope}
          onClose={close}
          onEnter={keepOpen}
          onLeave={scheduleClose}
          onPin={(pin) => {
            pinned.current = pin;
            if (pin) keepOpen();
          }}
          opener={inputRef}
        />
      )}
    </div>
  );
}

// --- Popover -------------------------------------------------------------------

function ownerLabel(info: VariableInfo, environments: EnvSummary[]): { icon: ReactNode; label: string } {
  const icon = "size-3.5 shrink-0 text-muted";
  switch (info.owner.kind) {
    case "environment": {
      const path = info.owner.path;
      const name = environments.find((e) => e.path === path)?.name ?? info.source.replace(/^Environment: /, "");
      return { icon: <Layers className={icon} />, label: name };
    }
    case "workspace":
      return { icon: <Globe className={icon} />, label: "Workspace" };
    case "collection":
      return { icon: <Package className={icon} />, label: info.source };
    case "folder":
      return { icon: <Folder className={icon} />, label: info.source };
    case "request":
      return { icon: <FileText className={icon} />, label: "This request" };
    case "data":
      return { icon: <Table2 className={icon} />, label: info.source };
    case "runtime":
      return { icon: <Zap className={icon} />, label: "Runtime" };
  }
}

function VarPopover({
  name,
  anchor,
  scope,
  onClose,
  onEnter,
  onLeave,
  onPin,
  opener,
}: {
  name: string;
  anchor: DOMRect;
  scope: VariableScope;
  onClose: () => void;
  onEnter: () => void;
  onLeave: () => void;
  onPin: (pinned: boolean) => void;
  opener: RefObject<HTMLInputElement | null>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: anchor.left, top: anchor.bottom + 6 });
  const environments = useApp((s) => s.workspace?.environments ?? []);
  const info = scope.variables?.find((v) => v.name === name) ?? null;

  // Below the token, kept inside the window (above it when there is no room).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const below = anchor.bottom + 6;
    const top = below + r.height > window.innerHeight - 4 ? Math.max(4, anchor.top - r.height - 6) : below;
    setPos({ left: Math.max(4, Math.min(anchor.left, window.innerWidth - r.width - 4)), top });
  }, [anchor]);

  useEffect(() => {
    const inside = (t: EventTarget | null) => t instanceof Node && !!ref.current?.contains(t);
    const onDown = (e: globalThis.MouseEvent) => {
      if (!inside(e.target)) onClose();
    };
    const onScroll = (e: Event) => {
      if (!inside(e.target) && e.target !== opener.current) onClose();
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose, opener]);

  const onKeyDown = (e: KeyboardEvent) => {
    // Keep keys typed here away from the editor's shortcuts.
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      opener.current?.focus();
    }
  };

  const header = info ? ownerLabel(info, environments) : null;

  return createPortal(
    <div
      ref={ref}
      role="dialog"
      aria-label={`Variable ${name}`}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      onKeyDown={onKeyDown}
      onFocus={() => onPin(true)}
      style={{ left: pos.left, top: pos.top }}
      className="fixed z-50 w-80 rounded-md border border-line bg-raised text-[12.5px] text-fg shadow-xl"
    >
      <div className="flex items-center gap-1.5 border-b border-line px-3 py-2 font-mono text-[12px]">
        <Braces className="size-3.5 shrink-0 text-accent" />
        <span className="selectable truncate font-medium">{name}</span>
      </div>
      {!info ? (
        scope.variables ? (
          <UndefinedBody name={name} scope={scope} onDone={onClose} />
        ) : (
          <p className="px-3 py-2.5 text-muted">Loading…</p>
        )
      ) : info.owner.kind === "environment" ? (
        <EnvBody info={info} envPath={info.owner.path} header={header!} onPin={onPin} />
      ) : info.owner.kind === "request" ? (
        <RequestBody info={info} tabKey={scope.tabKey} header={header!} onPin={onPin} />
      ) : (
        <ReadOnlyBody info={info} header={header!} onClose={onClose} />
      )}
    </div>,
    document.body,
  );
}

function Header({
  header,
  editLabel,
  onEdit,
}: {
  header: { icon: ReactNode; label: string };
  editLabel?: string;
  onEdit?: () => void;
}) {
  return (
    <div className="flex h-9 items-center gap-1.5 pl-3 pr-1.5">
      {header.icon}
      <span className="truncate font-medium">{header.label}</span>
      {onEdit && editLabel && (
        <IconButton label={editLabel} onClick={onEdit} className="ml-auto size-6 text-accent">
          <Pencil className="size-3.5" />
        </IconButton>
      )}
    </div>
  );
}

function Row({ label, children, dim, title }: { label: string; children: ReactNode; dim?: boolean; title?: string }) {
  return (
    <div className="flex items-baseline gap-3 px-3 py-1" title={title}>
      <span className="w-14 shrink-0 text-muted">{label}</span>
      <span className={cn("selectable min-w-0 flex-1 break-all font-mono text-[12px]", dim && "text-muted")}>
        {children}
      </span>
    </div>
  );
}

const fieldClass =
  "h-7 w-full min-w-0 rounded border border-line bg-surface px-1.5 font-mono text-[12px] outline-none focus:border-accent";

function EditField({
  label,
  value,
  onChange,
  autoFocus,
  placeholder,
  type,
  onSubmit,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  autoFocus?: boolean;
  placeholder?: string;
  type?: string;
  onSubmit: () => void;
}) {
  return (
    <label className="flex items-center gap-3 px-3 py-1">
      <span className="w-14 shrink-0 text-muted">{label}</span>
      <input
        value={value}
        type={type}
        autoFocus={autoFocus}
        placeholder={placeholder}
        spellCheck={false}
        aria-label={label}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onSubmit();
          }
        }}
        className={fieldClass}
      />
    </label>
  );
}

function Actions({
  saving,
  error,
  onCancel,
  onSave,
  saveLabel = "Save",
}: {
  saving: boolean;
  error: string | null;
  onCancel?: () => void;
  onSave: () => void;
  saveLabel?: string;
}) {
  return (
    <>
      {error && (
        <p role="alert" className="flex items-start gap-1.5 px-3 pt-1 text-xs text-danger">
          <TriangleExclamationPoint className="mt-px size-3.5 shrink-0" />
          {error}
        </p>
      )}
      <div className="flex justify-end gap-1.5 px-3 pb-2.5 pt-1.5">
        {onCancel && (
          <Button onClick={onCancel} disabled={saving} className="h-7 text-xs">
            Cancel
          </Button>
        )}
        <Button variant="primary" onClick={onSave} disabled={saving} className="h-7 text-xs">
          {saving && <Loader2 className="size-3.5 animate-spin" />}
          {saveLabel}
        </Button>
      </div>
    </>
  );
}

/** Runs a save, keeping its progress and error for the form. */
function useSaving() {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (action: () => Promise<void> | void): Promise<boolean> => {
    setSaving(true);
    setError(null);
    try {
      await action();
      return true;
    } catch (err) {
      setError(toAppError(err).message);
      return false;
    } finally {
      setSaving(false);
    }
  };
  return { saving, error, run, setError };
}

/** An environment variable: its shared value and this computer's override. */
function EnvBody({
  info,
  envPath,
  header,
  onPin,
}: {
  info: VariableInfo;
  envPath: string;
  header: { icon: ReactNode; label: string };
  onPin: (pinned: boolean) => void;
}) {
  const workspacePath = useApp((s) => s.workspace?.path ?? null);
  const contextVersion = useApp((s) => s.contextVersion);
  const [row, setRow] = useState<EnvVariableView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [shared, setShared] = useState("");
  const [local, setLocal] = useState("");
  const [secret, setSecret] = useState("");
  const [revealed, setRevealed] = useState<string | null>(null);
  const { saving, error, run, setError } = useSaving();

  useEffect(() => {
    if (!workspacePath) return;
    let live = true;
    ipc
      .readEnvironment(workspacePath, envPath)
      .then((doc) => {
        if (!live) return;
        setRow(doc.variables.find((v) => v.enabled && v.name.trim() === info.name) ?? null);
        setLoadError(null);
      })
      .catch((err) => live && setLoadError(toAppError(err).message));
    return () => {
      live = false;
    };
  }, [workspacePath, envPath, info.name, contextVersion]);

  const startEdit = () => {
    if (!row) return;
    setShared(row.value);
    setLocal(row.localValue ?? "");
    setSecret("");
    setError(null);
    setEditing(true);
    onPin(true);
  };
  const stopEdit = () => {
    setEditing(false);
    setError(null);
  };
  const save = async () => {
    if (!row) return;
    const ok = await run(() =>
      editEnvironmentVariable(
        envPath,
        info.name,
        row.secret ? { secretValue: secret } : { value: shared, localValue: local === "" ? null : local },
      ),
    );
    if (ok) {
      setRevealed(null);
      setEditing(false);
    }
  };
  const reveal = async () => {
    if (revealed !== null) return setRevealed(null);
    if (!workspacePath) return;
    try {
      setRevealed((await ipc.revealSecret(workspacePath, envPath, info.name)) ?? "");
    } catch (err) {
      setError(toAppError(err).message);
    }
  };

  if (loadError) return <p className="px-3 py-2.5 text-danger">{loadError}</p>;
  if (!row) {
    return (
      <>
        <Header header={header} />
        <Row label="Value">{info.value}</Row>
        <div className="h-2" />
      </>
    );
  }

  const localInUse = row.localValue !== null;
  return (
    <>
      <Header
        header={header}
        editLabel={`Edit ${info.name}`}
        onEdit={editing ? undefined : startEdit}
      />
      {row.secret ? (
        editing ? (
          <>
            <EditField label="Secret" type="password" value={secret} onChange={setSecret} autoFocus placeholder="New value" onSubmit={save} />
            <Actions saving={saving} error={error} onCancel={stopEdit} onSave={save} />
          </>
        ) : (
          <>
            <div className="flex items-center gap-3 px-3 py-1">
              <span className="w-14 shrink-0 text-muted">Secret</span>
              <span className="selectable min-w-0 flex-1 break-all font-mono text-[12px]">
                {!row.hasSecretValue ? <span className="text-muted">Not set on this computer</span> : revealed ?? info.value}
              </span>
              {row.hasSecretValue && (
                <IconButton label={revealed !== null ? "Hide value" : "Show value"} onClick={reveal} className="size-6">
                  {revealed !== null ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                </IconButton>
              )}
            </div>
            {error && <p className="px-3 text-xs text-danger">{error}</p>}
            <p className="px-3 pb-2.5 pt-1 text-xs text-muted">Stored in the system keychain, never in the workspace files.</p>
          </>
        )
      ) : editing ? (
        <>
          <EditField label="Shared" value={shared} onChange={setShared} onSubmit={save} />
          <EditField label="Local" value={local} onChange={setLocal} autoFocus placeholder="No override" onSubmit={save} />
          <p className="px-3 pt-0.5 text-xs text-muted">
            Shared is committed with the workspace; Local only applies on this computer. Leave Local empty to use Shared.
          </p>
          <Actions saving={saving} error={error} onCancel={stopEdit} onSave={save} />
        </>
      ) : (
        <>
          <Row label="Shared" dim={localInUse} title={localInUse ? "Overridden by the local value" : "In use"}>
            {row.value || <span className="text-muted">(empty)</span>}
          </Row>
          <Row label="Local" dim={!localInUse} title={localInUse ? "In use (only on this computer)" : undefined}>
            {localInUse ? row.localValue || <span className="text-muted">(empty)</span> : "—"}
          </Row>
          <div className="h-2" />
        </>
      )}
    </>
  );
}

/** A variable from the request's own Vars, edited in the (unsaved) draft. */
function RequestBody({
  info,
  tabKey,
  header,
  onPin,
}: {
  info: VariableInfo;
  tabKey: string;
  header: { icon: ReactNode; label: string };
  onPin: (pinned: boolean) => void;
}) {
  const update = useEditors((s) => s.update);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(info.value);
  const save = () => {
    update(tabKey, (d) => ({
      ...d,
      variables: d.variables.map((v) => (isEnabled(v) && v.name.trim() === info.name ? { ...v, value } : v)),
    }));
    setEditing(false);
  };
  return (
    <>
      <Header
        header={header}
        editLabel={`Edit ${info.name}`}
        onEdit={
          editing
            ? undefined
            : () => {
                setValue(info.value);
                setEditing(true);
                onPin(true);
              }
        }
      />
      {editing ? (
        <>
          <EditField label="Value" value={value} onChange={setValue} autoFocus onSubmit={save} />
          <Actions saving={false} error={null} onCancel={() => setEditing(false)} onSave={save} />
        </>
      ) : (
        <>
          <Row label="Value">{info.value || <span className="text-muted">(empty)</span>}</Row>
          <p className="px-3 pb-2.5 pt-1 text-xs text-muted">Set in the Vars tab of this request.</p>
        </>
      )}
    </>
  );
}

/** Workspace, collection and folder variables (edited in their settings), and runtime or data ones. */
function ReadOnlyBody({
  info,
  header,
  onClose,
}: {
  info: VariableInfo;
  header: { icon: ReactNode; label: string };
  onClose: () => void;
}) {
  const openDoc = useApp((s) => s.openDoc);
  const owner = info.owner;
  const openSettings =
    owner.kind === "workspace"
      ? () => openDoc("workspace", null)
      : owner.kind === "collection" || owner.kind === "folder"
        ? () => openDoc("container", owner.path)
        : null;
  const where =
    owner.kind === "workspace" ? "workspace settings" : owner.kind === "collection" ? "collection settings" : "folder settings";
  return (
    <>
      <Header
        header={header}
        editLabel={openSettings ? `Edit in ${where}` : undefined}
        onEdit={
          openSettings
            ? () => {
                onClose();
                openSettings();
              }
            : undefined
        }
      />
      <Row label="Value">{info.value || <span className="text-muted">(empty)</span>}</Row>
      {openSettings ? (
        <button
          type="button"
          onClick={() => {
            onClose();
            openSettings();
          }}
          className="mx-3 mb-2.5 mt-1 inline-flex items-center gap-1 text-xs text-accent hover:underline"
        >
          <ExternalLink className="size-3" />
          Open {where}
        </button>
      ) : (
        <p className="px-3 pb-2.5 pt-1 text-xs text-muted">
          {owner.kind === "runtime"
            ? "Set by a script for this session. Clear it from the Vars tab."
            : "From the runner's data file for this iteration."}
        </p>
      )}
    </>
  );
}

/** A reference nothing defines: offers to define it. */
function UndefinedBody({ name, scope, onDone }: { name: string; scope: VariableScope; onDone: () => void }) {
  const update = useEditors((s) => s.update);
  const [value, setValue] = useState("");
  const { saving, error, run } = useSaving();
  const env = scope.environment;

  const addToEnv = async () => {
    if (!env) return;
    if (await run(() => editEnvironmentVariable(env.path, name, { value }))) onDone();
  };
  const addToRequest = () => {
    update(scope.tabKey, (d) => ({ ...d, variables: [...d.variables, { name, value }] }));
    onDone();
  };

  return (
    <>
      <div className="flex items-center gap-1.5 px-3 pb-1 pt-2.5 text-warn">
        <TriangleExclamationPoint className="size-3.5 shrink-0" />
        Not defined{env ? "" : " (no environment selected)"}
      </div>
      <EditField label="Value" value={value} onChange={setValue} autoFocus onSubmit={env ? addToEnv : addToRequest} />
      {error && (
        <p role="alert" className="px-3 pt-1 text-xs text-danger">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-1.5 px-3 pb-2.5 pt-1.5">
        <Button onClick={addToRequest} disabled={saving} className="h-7 text-xs" variant={env ? "secondary" : "primary"}>
          Add to request Vars
        </Button>
        {env && (
          <Button variant="primary" onClick={addToEnv} disabled={saving} className="h-7 max-w-44 text-xs" title={`Add to the "${env.name}" environment`}>
            {saving && <Loader2 className="size-3.5 animate-spin" />}
            <span className="truncate">Add to {env.name}</span>
          </Button>
        )}
      </div>
    </>
  );
}
