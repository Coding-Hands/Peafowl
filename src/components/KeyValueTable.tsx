import { useState } from "react";
import { FileUp, Trash2 } from "lucide-react";
import { pickFile } from "../lib/ipc";
import type { MultipartField } from "../lib/types";
import { cn } from "../lib/utils";
import { SuggestInput } from "./SuggestInput";
import { IconButton } from "./ui";
import { VarInput } from "./VarInput";

type Row = MultipartField;

const inputClass =
  "h-7 w-full min-w-0 rounded border border-transparent bg-transparent px-1.5 font-mono text-[12px] outline-none hover:border-line focus:border-accent focus:bg-surface";

/**
 * Editable key/value rows. A trailing empty row turns into a real row as soon
 * as the user types into it, so there is no separate "Add" step.
 */
export function KeyValueTable({
  rows,
  onChange,
  label,
  allowDisable = true,
  withFiles = false,
  keyPlaceholder = "Key",
  valuePlaceholder = "Value",
  variables = true,
  keySuggestions,
  valueSuggestions,
}: {
  rows: Row[];
  onChange: (rows: Row[]) => void;
  label: string;
  allowDisable?: boolean;
  /** Multipart mode: each row can be text or a file. */
  withFiles?: boolean;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  /** Highlight `{{variable}}` references (in a request editor, with details on hover). */
  variables?: boolean;
  /** Offer these keys in a dropdown (any other key can still be typed). */
  keySuggestions?: readonly string[];
  /** Offer typical values for a row's key in a dropdown. */
  valueSuggestions?: (key: string) => readonly string[];
}) {
  const TextInput = variables ? VarInput : "input";
  // The row whose value list opens after its key was picked from the list.
  const [openValueRow, setOpenValueRow] = useState<number | null>(null);
  const display = [...rows, { key: "", value: "" } as Row];

  const updateRow = (index: number, change: Partial<Row>) => {
    const next = [...rows];
    if (index === rows.length) next.push({ key: "", value: "", ...change });
    else next[index] = { ...next[index], ...change };
    onChange(next);
  };
  const removeRow = (index: number) => onChange(rows.filter((_, i) => i !== index));

  return (
    <table className="w-full table-fixed border-collapse text-left" aria-label={label}>
      <thead>
        <tr className="text-[11px] text-muted">
          {allowDisable && <th className="w-7" aria-label="Enabled" />}
          <th className="w-[38%] px-1.5 py-1 font-medium">{keyPlaceholder}</th>
          {withFiles && <th className="w-20 px-1.5 py-1 font-medium">Type</th>}
          <th className="px-1.5 py-1 font-medium">{valuePlaceholder}</th>
          <th className="w-8" aria-label="Actions" />
        </tr>
      </thead>
      <tbody>
        {display.map((row, i) => {
          const ghost = i === rows.length;
          const enabled = row.enabled !== false;
          const isFile = withFiles && row.type === "file";
          return (
            <tr key={i} className={cn("group border-t border-line", !enabled && !ghost && "opacity-55")}>
              {allowDisable && (
                <td className="text-center">
                  {!ghost && (
                    <input
                      type="checkbox"
                      checked={enabled}
                      aria-label={`Enable ${row.key || "row"}`}
                      onChange={(e) => updateRow(i, { enabled: e.target.checked ? undefined : false })}
                      className="accent-[var(--accent)]"
                    />
                  )}
                </td>
              )}
              <td className="py-0.5 pr-1">
                {keySuggestions ? (
                  <SuggestInput
                    variables={variables}
                    suggestions={keySuggestions}
                    listLabel={`${keyPlaceholder} suggestions`}
                    value={row.key}
                    placeholder={ghost ? `Add ${keyPlaceholder.toLowerCase()}` : keyPlaceholder}
                    aria-label={`${keyPlaceholder} ${i + 1}`}
                    onChange={(key) => updateRow(i, { key })}
                    onPick={(key) => {
                      if (!isFile && !row.value && valueSuggestions?.(key).length) setOpenValueRow(i);
                    }}
                    className={inputClass}
                    spellCheck={false}
                  />
                ) : (
                  <TextInput
                    value={row.key}
                    placeholder={ghost ? `Add ${keyPlaceholder.toLowerCase()}` : keyPlaceholder}
                    aria-label={`${keyPlaceholder} ${i + 1}`}
                    onChange={(e) => updateRow(i, { key: e.target.value })}
                    className={inputClass}
                    spellCheck={false}
                  />
                )}
              </td>
              {withFiles && (
                <td className="py-0.5 pr-1">
                  {!ghost && (
                    <select
                      value={row.type ?? "text"}
                      aria-label={`Type of ${row.key || "row"}`}
                      onChange={(e) =>
                        updateRow(i, { type: e.target.value === "file" ? "file" : undefined, value: "" })
                      }
                      className="h-7 w-full rounded border border-line bg-surface px-1 text-[12px]"
                    >
                      <option value="text">Text</option>
                      <option value="file">File</option>
                    </select>
                  )}
                </td>
              )}
              <td className="py-0.5 pr-1">
                {isFile ? (
                  <button
                    type="button"
                    onClick={async () => {
                      const file = await pickFile(`Choose a file for "${row.key}"`);
                      if (file) updateRow(i, { value: file });
                    }}
                    title={row.value || "Choose file"}
                    className="flex h-7 w-full items-center gap-1.5 rounded border border-line px-1.5 text-left text-[12px] hover:bg-hover"
                  >
                    <FileUp className="size-3.5 shrink-0 text-muted" />
                    <span className={cn("truncate font-mono", !row.value && "text-muted")}>
                      {row.value || "Choose file…"}
                    </span>
                  </button>
                ) : valueSuggestions ? (
                  <SuggestInput
                    variables={variables}
                    suggestions={valueSuggestions(row.key)}
                    listLabel={`${row.key.trim() || valuePlaceholder} values`}
                    value={row.value}
                    placeholder={valuePlaceholder}
                    aria-label={`${valuePlaceholder} ${i + 1}`}
                    onChange={(value) => updateRow(i, { value })}
                    autoOpen={openValueRow === i}
                    onAutoOpened={() => setOpenValueRow(null)}
                    className={inputClass}
                    spellCheck={false}
                  />
                ) : (
                  <TextInput
                    value={row.value}
                    placeholder={valuePlaceholder}
                    aria-label={`${valuePlaceholder} ${i + 1}`}
                    onChange={(e) => updateRow(i, { value: e.target.value })}
                    className={inputClass}
                    spellCheck={false}
                  />
                )}
              </td>
              <td className="text-center">
                {!ghost && (
                  <IconButton
                    label={`Remove ${row.key || "row"}`}
                    onClick={() => removeRow(i)}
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
