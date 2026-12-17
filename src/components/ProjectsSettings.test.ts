// P2-17: the Settings register form sends a one-component project, with the
// identity only when both its fields are filled.
import { describe, expect, it } from "vitest";

import { draftToProject } from "./ProjectsSettings";

const draft = { name: " hattera ", path: " /work/hattera ", gitDirName: ".pgit", defaultBranch: "main", integrationBranch: "", commitName: "", commitEmail: "" };

describe("ProjectsSettings register form (P2-17)", () => {
  it("trims fields, leaves an empty integration branch null and sends no identity unless both parts are set", () => {
    expect(draftToProject(draft)).toEqual({
      name: "hattera",
      components: [{ componentId: "app", path: "/work/hattera", gitDirName: ".pgit", defaultBranch: "main", integrationBranch: null, commitIdentity: null }],
    });
    expect(draftToProject({ ...draft, commitName: "Owner" }).components[0]!.commitIdentity).toBeNull();
    expect(draftToProject({ ...draft, commitName: "Owner", commitEmail: "owner@example.invalid", integrationBranch: "v2/integration" }).components[0]).toMatchObject({
      integrationBranch: "v2/integration", commitIdentity: { name: "Owner", email: "owner@example.invalid" },
    });
  });
});
