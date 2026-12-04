import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { headerNameSuggestions, headerValueSuggestions } from "../lib/headers";
import type { MultipartField } from "../lib/types";
import { KeyValueTable } from "./KeyValueTable";

function Headers({ suggest = true }: { suggest?: boolean }) {
  const [rows, setRows] = useState<MultipartField[]>([]);
  return (
    <KeyValueTable
      label="Headers"
      keyPlaceholder="Header"
      variables={false}
      rows={rows}
      onChange={setRows}
      {...(suggest ? { keySuggestions: headerNameSuggestions(), valueSuggestions: headerValueSuggestions } : {})}
    />
  );
}

describe("KeyValueTable header suggestions", () => {
  it("picks a header, then offers its values without filling one in", () => {
    render(<Headers />);
    const key = screen.getByRole("combobox", { name: "Header 1" });
    fireEvent.change(key, { target: { value: "content-t" } });
    fireEvent.mouseDown(screen.getByRole("option", { name: "Content-Type" }));
    expect(key).toHaveValue("Content-Type");

    const value = screen.getByRole("combobox", { name: "Value 1" });
    expect(value).toHaveValue("");
    expect(value).toHaveFocus();
    const values = within(screen.getByRole("listbox", { name: "Content-Type values" }));
    fireEvent.mouseDown(values.getByRole("option", { name: "application/json" }));
    expect(value).toHaveValue("application/json");
  });

  it("offers no values for an unknown header", () => {
    render(<Headers />);
    fireEvent.change(screen.getByRole("combobox", { name: "Header 1" }), { target: { value: "X-Custom" } });
    const value = screen.getByRole("combobox", { name: "Value 1" });
    fireEvent.keyDown(value, { key: "ArrowDown" });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("uses plain inputs when no suggestions are given", () => {
    render(<Headers suggest={false} />);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Header 1" })).toBeInTheDocument();
  });
});
