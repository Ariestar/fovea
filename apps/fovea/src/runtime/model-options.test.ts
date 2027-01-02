import { expect, test } from "nsh/test";
import { isElevatedAgentMode, modeConfigOption, visibleModelOptions } from "./model-options";

test("mode option is removed from model settings and elevated access names only affect tone", () => {
  const mode = { id: "mode", name: "Mode", current: "auto", values: [{ value: "auto", name: "Auto" }, { value: "plan", name: "Plan" }] };
  const effort = { id: "effort", name: "Effort", current: "high", values: [{ value: "high", name: "High" }] };
  expect(modeConfigOption([effort, mode])?.id).toBe("mode");
  expect(visibleModelOptions([effort, mode]).map((item) => item.id)).toEqual(["effort"]);
  expect(visibleModelOptions([{ id: "sessionMode", name: "Session Mode", current: "build", values: [{ value: "build", name: "Build" }] }]).length).toBe(0);
  expect(isElevatedAgentMode("plan", "Plan")).toBe(false);
  expect(isElevatedAgentMode("default", "Default")).toBe(false);
  expect(isElevatedAgentMode("acceptEdits", "Accept edits")).toBe(true);
  expect(isElevatedAgentMode("auto", "Auto")).toBe(true);
  expect(isElevatedAgentMode("bypassPermissions", "Bypass permissions")).toBe(true);
});
