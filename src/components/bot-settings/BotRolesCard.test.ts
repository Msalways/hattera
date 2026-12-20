import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { UNCHECKED_ASSURANCE, type RolePolicy } from "../../../shared/routing";
import { BotRolesList, rolePatchFor } from "./BotRolesCard";

const role = (roleId: string, bots: string[], botsSource: RolePolicy["botsSource"] = "owner"): RolePolicy => ({
  roleId, defaultTier: "standard", writerClass: "reader", version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: UNCHECKED_ASSURANCE, allowedTiers: ["standard"], highRiskTiers: [], diversity: [],
  required: {}, bots, botsSource, source: "seed", updatedAt: 1,
});

describe("roles on a bot's Model page (UI-51)", () => {
  it("binds the bot to a role and keeps the other bots", () => {
    expect(rolePatchFor(role("reviewer", ["pepper"]), "scout", true)).toEqual({ roleId: "reviewer", bots: ["pepper", "scout"] });
    expect(rolePatchFor(role("reviewer", ["pepper", "scout"]), "scout", false)).toEqual({ roleId: "reviewer", bots: ["pepper"] });
    // binding twice never lists the bot twice
    expect(rolePatchFor(role("reviewer", ["scout"]), "scout", true)).toEqual({ roleId: "reviewer", bots: ["scout"] });
  });

  it("is a control per role, checked where the bot serves it, that sends the patch", () => {
    const onToggle = vi.fn();
    const roles = [role("lead", [], "default"), role("reviewer", ["scout"])];
    const html = renderToStaticMarkup(createElement(BotRolesList, { botId: "scout", botName: "Scout", roles, busy: false, onToggle }));
    expect(html).toContain('aria-label="Scout serves lead"');
    expect(html).toMatch(/<input type="checkbox" aria-label="Scout serves reviewer"[^>]*checked=""/);
    expect(html).not.toMatch(/<input type="checkbox" aria-label="Scout serves lead"[^>]*checked=""/);
    expect(html).toContain("The Chief of Staff serves this role until you choose its bots.");
    const element = BotRolesList({ botId: "scout", botName: "Scout", roles, busy: false, onToggle });
    const items = (element as { props: { children: Array<{ props: { children: Array<{ props: { children: Array<{ props: { onChange?: () => void } }> } }> } }> } }).props.children;
    items[0]!.props.children[0]!.props.children[0]!.props.onChange!();
    expect(onToggle).toHaveBeenCalledWith({ roleId: "lead", bots: ["scout"] });
  });

  it("says where roles come from when there are none", () => {
    const html = renderToStaticMarkup(createElement(BotRolesList, { botId: "scout", botName: "Scout", roles: [], busy: false, onToggle: vi.fn() }));
    expect(html).toContain("Roles come from Model routing in Settings.");
  });
});
