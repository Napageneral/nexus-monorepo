import { expect, it, vi } from "vitest";
import type { RuntimeBrowserClient } from "../runtime.ts";
import { loadAgentSkills, type AgentSkillsState } from "./agent-skills.ts";

it("loads the workspace skill report for the requested agent with skills.list", async () => {
  const report = { workspaceDir: "/workspace", managedSkillsDir: "/skills", skills: [] };
  const request = vi.fn().mockResolvedValue(report);
  const state: AgentSkillsState = {
    client: { request } as unknown as RuntimeBrowserClient,
    connected: true,
    agentSkillsLoading: false,
    agentSkillsError: null,
    agentSkillsReport: null,
    agentSkillsAgentId: null,
  };
  await loadAgentSkills(state, "writer");
  expect(request).toHaveBeenCalledExactlyOnceWith("skills.list", { agentId: "writer" });
  expect(state.agentSkillsReport).toBe(report);
  expect(state.agentSkillsAgentId).toBe("writer");
  expect(state.agentSkillsLoading).toBe(false);
});
