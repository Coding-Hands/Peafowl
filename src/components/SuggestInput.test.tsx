import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { SuggestInput } from "./SuggestInput";

const SUGGESTIONS = ["Accept", "Content-Type", "Connection", "User-Agent"];

function Harness({ initial = "", suggestions = SUGGESTIONS }: { initial?: string; suggestions?: string[] }) {
  const [value, setValue] = useState(initial);
  return (
    <SuggestInput
      variables={false}
      value={value}
      onChange={setValue}
      suggestions={suggestions}
      listLabel="Header suggestions"
      aria-label="Header"
    />
  );
}

const input = () => screen.getByRole("combobox", { name: "Header" });
const shown = () => within(screen.getByRole("listbox")).getAllByRole("option").map((o) => o.textContent);

describe("SuggestInput", () => {
  it("lists every suggestion when an empty field is clicked", () => {
    render(<Harness />);
    fireEvent.click(input());
    expect(shown()).toEqual(SUGGESTIONS);
  });

  it("shows the whole list from the arrow button, marking the current value", () => {
    render(<Harness initial="Connection" />);
    fireEvent.mouseDown(screen.getByRole("button", { name: "Show header suggestions" }));
    expect(shown()).toEqual(SUGGESTIONS);
    expect(screen.getByRole("option", { name: "Connection" })).toHaveAttribute("aria-selected", "true");
    fireEvent.mouseDown(screen.getByRole("option", { name: "Accept" }));
    expect(input()).toHaveValue("Accept");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("filters by substring while typing and picks with the keyboard", () => {
    render(<Harness />);
    fireEvent.change(input(), { target: { value: "con" } });
    expect(shown()).toEqual(["Content-Type", "Connection"]);
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(input()).toHaveValue("Connection");
  });

  it("keeps values that aren't suggested", () => {
    render(<Harness />);
    fireEvent.change(input(), { target: { value: "X-Custom" } });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(input()).toHaveValue("X-Custom");
  });

  it("opens with the arrow key and closes with Escape", () => {
    render(<Harness initial="Accept" />);
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    expect(shown()).toHaveLength(4);
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("keeps an exact match on Enter instead of a longer suggestion", () => {
    render(<Harness suggestions={["gzip, deflate, br", "gzip", "identity"]} />);
    fireEvent.change(input(), { target: { value: "gzip" } });
    expect(shown()).toEqual(["gzip, deflate, br", "gzip"]);
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(input()).toHaveValue("gzip");
  });

  it("keeps focus in the input when the list itself is pressed (scrollbar, padding)", () => {
    render(<Harness />);
    fireEvent.click(input());
    expect(fireEvent.mouseDown(screen.getByRole("listbox"))).toBe(false); // default prevented
  });

  it("closes when a container of the input scrolls, not when something else does", () => {
    render(
      <div data-testid="pane">
        <Harness />
        <div data-testid="other" />
      </div>,
    );
    fireEvent.click(input());
    fireEvent.scroll(screen.getByTestId("other"));
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    fireEvent.scroll(screen.getByTestId("pane"));
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });
});
