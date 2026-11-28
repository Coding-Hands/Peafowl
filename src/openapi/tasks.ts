// Worker tasks for spec synchronization and OpenAPI export (plan §7.4–7.6).

import { validate } from "@scalar/openapi-parser";
import { stringify as toYaml } from "yaml";
import type { ExportData } from "../interop/plan";
import type { ImportPlan } from "./convert";
import { convert } from "./convert";
import { diffSpecs, type SpecDiff } from "./diff";
import { toOpenApi } from "./export";
import { buildResult, loadDocument, parseDocument, type LoadInput, type RefReader } from "./load";

export interface DiffInput {
  /** The collection's saved spec copy (self-contained). */
  oldText: string;
  oldFileName: string;
  /** The new version of the spec. */
  next: LoadInput;
}

export type DiffOutput =
  | { status: "needsHosts"; hosts: string[] }
  | { status: "error"; message: string }
  | {
      status: "ok";
      diff: SpecDiff;
      oldPlan: ImportPlan;
      /** Includes the new source metadata and spec copy. */
      newPlan: ImportPlan;
      specVersion: string;
      /** Validation errors in the new spec. */
      errors: string[];
      /** What the import can't represent (unsupported features). */
      warnings: string[];
    };

const noRefs: RefReader = () => Promise.reject(new Error("The saved spec copy should be self-contained."));

export async function specDiff(input: DiffInput, readRef: RefReader): Promise<DiffOutput> {
  const old = await loadDocument({ text: input.oldText, source: { kind: "file", fileName: input.oldFileName }, allowedHosts: [] }, noRefs);
  if (old.status !== "ok") {
    return { status: "error", message: `The saved copy of the previous spec couldn't be read: ${old.status === "error" ? old.message : "unexpected references"}` };
  }
  const next = await loadDocument(input.next, readRef);
  if (next.status !== "ok") return next;
  const result = await buildResult(input.next, next);
  const oldPlan = convert(old.doc, { environmentsFromServers: false }).plan;
  return {
    status: "ok",
    diff: diffSpecs(old.doc, next.doc),
    oldPlan,
    newPlan: result.result.plan,
    specVersion: result.specVersion,
    errors: result.errors,
    warnings: result.result.notes,
  };
}

export interface ExportInput {
  data: ExportData;
  format: "yaml" | "json";
}

export type ExportOutput =
  | { status: "error"; message: string }
  | { status: "ok"; text: string; fileName: string; notes: string[]; errors: string[] };

export async function exportOpenApi(input: ExportInput): Promise<ExportOutput> {
  let source: Record<string, unknown> | null = null;
  if (input.data.specCopy) {
    try {
      const parsed = parseDocument(input.data.specCopy);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) source = parsed as Record<string, unknown>;
    } catch {
      source = null;
    }
  }
  const { doc, notes } = toOpenApi(input.data, source);
  // Check the result with the same validator used for imports.
  const validation = await validate(structuredClone(doc));
  const errors = (validation.errors ?? []).map((e) => {
    const where = Array.isArray(e.path) ? e.path.join("/") : (e.path ?? "");
    return where ? `${e.message} (at ${where})` : e.message;
  });
  const name = input.data.root.name.replace(/[<>:"/\\|?*]+/g, "-").trim() || "openapi";
  return input.format === "json"
    ? { status: "ok", text: JSON.stringify(doc, null, 2) + "\n", fileName: `${name}.openapi.json`, notes, errors }
    : { status: "ok", text: toYaml(doc, { aliasDuplicateObjects: false }), fileName: `${name}.openapi.yaml`, notes, errors };
}
