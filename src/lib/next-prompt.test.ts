// K2: the suggested next prompt is the reply's own closing offer, turned
// into the request the person would make. No offer, no suggestion.
import { describe, expect, it } from "vitest";
import { nextPromptFromReply, nextPromptSuggestion } from "./next-prompt";

describe("nextPromptFromReply", () => {
  it("turns a closing offer into the request it stands for", () => {
    expect(nextPromptFromReply("Fixed the parser.\n\nWant me to add a test for this?")).toBe("Add a test for this");
    expect(nextPromptFromReply("Done. Would you like me to open a pull request?")).toBe("Open a pull request");
    expect(nextPromptFromReply("All green. Do you want me to run the full suite?")).toBe("Run the full suite");
    expect(nextPromptFromReply("The build passes. Should I go ahead?")).toBe("Go ahead");
    expect(nextPromptFromReply("Shall I deploy it to staging?")).toBe("Deploy it to staging");
    expect(nextPromptFromReply("I can also update the README if you'd like.")).toBe("Update the README");
    expect(nextPromptFromReply("Let me know if you want me to tidy the imports.")).toBe("Tidy the imports");
  });

  it("speaks as the person: you becomes me, your becomes my", () => {
    expect(nextPromptFromReply("Want me to walk you through it?")).toBe("Walk me through it");
    expect(nextPromptFromReply("Should I update your config and send you the diff?")).toBe("Update my config and send me the diff");
    expect(nextPromptFromReply("Should I let you know when it finishes?")).toBe("Let me know when it finishes");
  });

  it("takes the first choice of an offer with alternatives", () => {
    expect(nextPromptFromReply("Want me to run the tests, or open a PR?")).toBe("Run the tests");
  });

  it("reads only the last line, through emphasis, list marks and curly quotes", () => {
    expect(nextPromptFromReply("Summary:\n- one\n- two\n\n**Want me to commit this?**")).toBe("Commit this");
    expect(nextPromptFromReply("Want me to commit?\n\nThat is all for now.")).toBeNull();
    expect(nextPromptFromReply("I can rename it if you’d like.")).toBe("Rename it");
  });

  it("offers nothing when the reply does not end on an offer", () => {
    expect(nextPromptFromReply("The tests pass.")).toBeNull();
    expect(nextPromptFromReply("What is the deadline?")).toBeNull();
    expect(nextPromptFromReply("```ts\nconst a = 1;\n```")).toBeNull();
    expect(nextPromptFromReply("")).toBeNull();
  });

  it("offers nothing when turning the words around would read wrongly", () => {
    // "you" is the one acting
    expect(nextPromptFromReply("Want me to check whether you have access?")).toBeNull();
    // the bot speaks of itself
    expect(nextPromptFromReply("Should I apply the fix I described?")).toBeNull();
    // too long for a one-line prompt
    expect(nextPromptFromReply(`Want me to ${"refactor the module ".repeat(8)}?`)).toBeNull();
  });

  it("offers nothing, never a wrong request, for an offer in another language", () => {
    // The patterns are English only until the release locale pass adds
    // others; until then a reply in another language gets no suggestion.
    for (const reply of [
      "Der Parser ist repariert.\n\nSoll ich einen Test dafür hinzufügen?",
      "Voulez-vous que j'ajoute un test pour cela ?",
      "¿Quieres que añada una prueba para esto?",
      "Wil je dat ik hier een test voor toevoeg?",
      "Quer que eu abra um pull request?",
      "Vuoi che esegua tutti i test?",
      "Хотите, чтобы я добавил тест?",
      "テストを追加しましょうか？",
      "要我为此添加一个测试吗？",
      "이 테스트를 추가할까요?",
    ]) {
      expect(nextPromptFromReply(reply), reply).toBeNull();
      expect(nextPromptSuggestion({ role: "bot", kind: "text", text: reply }), reply).toBeNull();
    }
  });
});

describe("nextPromptSuggestion", () => {
  const reply = { role: "bot" as const, kind: "text" as const, text: "Want me to add a test?" };

  it("comes from the newest message when it is a bot's text reply", () => {
    expect(nextPromptSuggestion(reply)).toEqual({ label: "Add a test", text: "Add a test" });
  });

  it("is none after a user line, a tool step, or in an empty chat", () => {
    expect(nextPromptSuggestion({ ...reply, role: "user" })).toBeNull();
    expect(nextPromptSuggestion({ ...reply, kind: "activity" })).toBeNull();
    expect(nextPromptSuggestion(undefined)).toBeNull();
  });
});
