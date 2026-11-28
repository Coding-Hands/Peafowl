import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { MethodPicker } from "./MethodPicker";

function Harness({ initial }: { initial: string }) {
  const [method, setMethod] = useState(initial);
  return <MethodPicker value={method} onChange={setMethod} />;
}

const input = () => screen.getByRole("combobox", { name: "HTTP method" });
const shown = () => within(screen.getByRole("listbox")).getAllByRole("option").map((o) => o.textContent);

describe("MethodPicker", () => {
  it("lists every method on open, whatever is selected", () => {
    render(<Harness initial="OPTIONS" />);
    fireEvent.click(input());
    expect(shown()).toEqual(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
    expect(screen.getByRole("option", { name: "OPTIONS" })).toHaveAttribute("aria-selected", "true");
  });

  it("picks a method with the mouse", () => {
    render(<Harness initial="OPTIONS" />);
    fireEvent.mouseDown(screen.getByRole("button", { name: "Show methods" }));
    fireEvent.mouseDown(screen.getByRole("option", { name: "POST" }));
    expect(input()).toHaveValue("POST");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("filters while typing and picks with the keyboard", () => {
    render(<Harness initial="GET" />);
    fireEvent.change(input(), { target: { value: "p" } });
    expect(shown()).toEqual(["POST", "PUT", "PATCH"]);
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(input()).toHaveValue("PUT");
  });

  it("keeps custom methods", () => {
    render(<Harness initial="GET" />);
    fireEvent.change(input(), { target: { value: "propfind" } });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(input()).toHaveValue("PROPFIND");
  });

  it("opens with the arrow key and closes with Escape", () => {
    render(<Harness initial="DELETE" />);
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    expect(shown()).toHaveLength(7);
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });
});
