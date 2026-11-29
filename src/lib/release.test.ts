import { describe, expect, it } from "vitest";
import { releaseStageLabel } from "./release";

describe("releaseStageLabel", () => {
  it("capitalises the stage", () => {
    expect(releaseStageLabel("beta")).toBe("Beta");
    expect(releaseStageLabel("alpha")).toBe("Alpha");
  });

  it("is null once there's no stage", () => {
    expect(releaseStageLabel(null)).toBeNull();
  });
});
