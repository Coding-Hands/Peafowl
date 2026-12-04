import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GitOverview } from "../lib/types";
import { useGit } from "../store/git";
import { SaveButton } from "./SaveButton";

const inRepo = { version: "2.48.1", versionOk: true, repo: {} } as unknown as GitOverview;

describe("SaveButton", () => {
  const onSave = vi.fn();
  const saveAndCommit = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useGit.setState({ overview: null, busy: null, saveAndCommit });
  });

  it("is a plain Save button outside a Git repository", () => {
    render(<SaveButton dirty saving={false} onSave={onSave} title="Save" />);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "More save actions" })).not.toBeInTheDocument();
  });

  it("offers Save and commit in a Git repository", () => {
    useGit.setState({ overview: inRepo });
    render(<SaveButton dirty saving={false} onSave={onSave} title="Save" />);
    fireEvent.click(screen.getByRole("button", { name: "More save actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Save and commit/ }));
    expect(saveAndCommit).toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("can commit a file that is already saved", () => {
    useGit.setState({ overview: inRepo });
    render(<SaveButton dirty={false} saving={false} onSave={onSave} title="Save" />);
    expect(screen.getByRole("button", { name: "Saved" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "More save actions" }));
    const [save] = screen.getAllByRole("menuitem");
    expect(save).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("menuitem", { name: /Save and commit/ }));
    expect(saveAndCommit).toHaveBeenCalled();
  });

  it("disables Save and commit while Git is busy", () => {
    useGit.setState({ overview: inRepo, busy: "push" });
    render(<SaveButton dirty saving={false} onSave={onSave} title="Save" />);
    fireEvent.click(screen.getByRole("button", { name: "More save actions" }));
    expect(screen.getByRole("menuitem", { name: /Save and commit/ })).toHaveAttribute("aria-disabled", "true");
  });

  it("closes its menu when the arrow is clicked again", () => {
    useGit.setState({ overview: inRepo });
    render(<SaveButton dirty saving={false} onSave={onSave} title="Save" />);
    const arrow = screen.getByRole("button", { name: "More save actions" });
    fireEvent.mouseDown(arrow);
    fireEvent.click(arrow);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.mouseDown(arrow);
    fireEvent.click(arrow);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(arrow).toHaveAttribute("aria-expanded", "false");
  });
});
