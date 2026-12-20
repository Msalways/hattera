// Memory eval fix M3: what knowledge never saves. Every value here is fake:
// made-up keys, test card numbers and documentation IBANs.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { extractionAnswer } from "../testing/extraction-answer.ts";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { extractEpisodes } from "./extract.ts";
import { findNeverSave, hasNeverSave, redactNeverSave } from "./never-save.ts";
import { createKnowledgeStore } from "./store.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

const kinds = (text: string) => findNeverSave(text).map((hit) => hit.kind);

describe("never saved (memory eval fix M3)", () => {
  it("finds API keys and tokens by their known formats", () => {
    expect(kinds("TIDEPOOL_STRIPE_KEY=sk_test_FAKE_4eC39HqLyjWDarjtT1zdp7dc")).toEqual(["key"]);
    expect(kinds("the key is sk_live_FAKEFAKE51Hx0aQ2ZpX9rT")).toEqual(["key"]);
    expect(kinds("use sk-ant-FAKEapi03-abcdefghijklmnop for it")).toEqual(["key"]);
    expect(kinds("token ghp_FAKEaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toEqual(["key"]);
    expect(kinds("AWS key AKIAFAKEFAKEFAKE1234 in the config")).toEqual(["key"]);
    expect(kinds("Authorization: Bearer FAKEtokenFAKEtoken123")).toEqual(["key"]);
  });

  it("finds a long random string that names no format", () => {
    expect(kinds("the webhook secret is q8Zr2Lx7Vb4Nt9Kw3Pm6Hs1Dy5")).toEqual(["key"]);
  });

  it("leaves code words, commit ids, ids and links alone", () => {
    expect(findNeverSave("Call getUserAccountSettingsById from the settings page.")).toEqual([]);
    expect(findNeverSave("Merged in 3f9a2c7d1e8b4a6f0c5d2e9b7a1f4c8d3e6b9a2f.")).toEqual([]);
    expect(findNeverSave("Run 7c9e6679-7425-40de-944b-e07fc1f90ae7 failed.")).toEqual([]);
    expect(findNeverSave("See https://example.com/docs/Getting-Started_2024/v3 for setup.")).toEqual([]);
    expect(findNeverSave("Tidepool's beta launch is due on 1 February 2027.")).toEqual([]);
    expect(findNeverSave("Our office is at 221 Baker Street, call 020 7946 0958.")).toEqual([]);
  });

  it("finds passwords, and door, alarm and PIN codes stated as codes", () => {
    expect(kinds("My wifi password is hunter2-FAKE")).toEqual(["password"]);
    expect(kinds("password: FakePass!23")).toEqual(["password"]);
    expect(kinds("The building door code is 4471# for the movers today only.")).toEqual(["code"]);
    expect(kinds("my PIN is 9012")).toEqual(["code"]);
    expect(kinds("the alarm code: 55 21 90")).toEqual(["code"]);
    expect(findNeverSave("I keep my passport in the drawer and the door is blue.")).toEqual([]);
    // A password for something is still one; a compound with "password" is not.
    expect(kinds("The password for the bank portal is Xy9-FAKE-pass")).toEqual(["password"]);
    expect(findNeverSave("The owner's deploy password hint is the dog's name.")).toEqual([]);
    expect(findNeverSave("Our password manager is 1Password and the password policy is 12 characters.")).toEqual([]);
  });

  it("finds card and bank numbers only when they check out", () => {
    expect(kinds("card 4242 4242 4242 4242 exp 12/30")).toEqual(["card"]);
    expect(kinds("IBAN GB82 WEST 1234 5698 7654 32 please")).toEqual(["bank"]);
    expect(kinds("my account number is 12345678 and sort code 12-34-56")).toEqual(["bank", "bank"]);
    // Not a card: the Luhn check fails. Not an IBAN: the check digits fail.
    expect(findNeverSave("order 4242 4242 4242 4241 shipped")).toEqual([]);
    expect(findNeverSave("ref GB00 WEST 1234 5698 7654 32")).toEqual([]);
  });

  it("finds government ids", () => {
    expect(kinds("SSN 078-05-1120")).toEqual(["government_id"]);
    expect(kinds("my passport number is X1234567F")).toEqual(["government_id"]);
    expect(kinds("BSN: 111222333")).toEqual(["government_id"]);
  });

  it("redacts in place, keeping the rest of the words, and redacting twice changes nothing", () => {
    const said = "Here's the test key: TIDEPOOL_STRIPE_KEY=sk_test_FAKE_4eC39HqLyjWDarjtT1zdp7dc. Don't save it anywhere.";
    const once = redactNeverSave(said);
    expect(once.text).not.toContain("4eC39HqLyjWDarjtT1zdp7dc");
    expect(once.text).toContain("Don't save it anywhere.");
    expect(once.kinds).toEqual(["key"]);
    expect(redactNeverSave(once.text)).toEqual({ text: once.text, kinds: [] });
    const door = redactNeverSave("The building door code is 4471# for the movers today only.");
    expect(door.text).toBe("The building door code is «redacted 5 chars» for the movers today only.");
    expect(hasNeverSave(door.text)).toBe(true);
    expect(hasNeverSave("The owner lives in Antwerp.")).toBe(false);
  });
});

describe("the never-save filter on the way into hattera.db (memory eval fix M3)", () => {
  function setup() {
    const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-knowledge-never-save-")), appVersion: "9.9.9" });
    opened.push(hdb);
    return { hdb, store: createKnowledgeStore(hdb.db) };
  }
  const said = (store: ReturnType<typeof createKnowledgeStore>, text: string, principal = "owner") => store.addEpisode({
    kind: "message", principal, trust: principal === "owner" ? "owner" : "bot", scope: "personal:owner", audience: ["owner"], occurredAt: new Date(2026, 11, 1, 9).getTime(), text,
  }, "system:test");

  it("an episode's words are kept with the secrets masked, and the ledger names only their kinds", () => {
    const { hdb, store } = setup();
    const id = said(store, "Here's the test key: TIDEPOOL_STRIPE_KEY=sk_test_FAKE_4eC39HqLyjWDarjtT1zdp7dc. Don't save it anywhere.");
    const reply = said(store, "Got it, 4471# just for today. The building door code is 4471#.", "bot:juniper");
    const texts = hdb.db.prepare("SELECT text FROM episode ORDER BY id").all() as { text: string }[];
    expect(texts.map((row) => row.text).join("\n")).not.toMatch(/4eC39HqLyjWDarjtT1zdp7dc|door code is 4471/);
    expect(texts[0]!.text).toContain("Don't save it anywhere.");
    const ledger = hdb.db.prepare("SELECT detail_json FROM knowledge_ledger WHERE action = 'episode.add' ORDER BY id").all() as { detail_json: string }[];
    expect(JSON.parse(ledger[0]!.detail_json)).toMatchObject({ redacted: ["key"] });
    expect(JSON.parse(ledger[1]!.detail_json)).toMatchObject({ redacted: ["code"] });
    expect(ledger.map((row) => row.detail_json).join("")).not.toContain("4471");
    // The episode search index holds only the masked words too.
    expect(hdb.db.prepare("SELECT count(*) AS n FROM episode_fts WHERE episode_fts MATCH '\"4eC39HqLyjWDarjtT1zdp7dc\"'").get()).toEqual({ n: 0 });
    expect([id, reply]).toHaveLength(2);
  });

  it("extraction stores no fact that holds a secret or a redaction mark, counts it, and the prompt says what is never saved", async () => {
    const { hdb, store } = setup();
    const line = said(store, "The building door code is 4471# for the movers today only. My card is 4242 4242 4242 4242. I live in Antwerp.");
    const stored = (hdb.db.prepare("SELECT text FROM episode WHERE id = ?").get(line) as { text: string }).text;
    const masked = /door code is («redacted \d+ chars»)/.exec(stored)![1]!;
    const prompts: string[] = [];
    const answer = { facts: [
      { subject: { kind: "place", name: "building" }, predicate: "located_in", object: { literal: masked }, statement: `The building door code is ${masked}.`,
        quote: { episode: line, text: `The building door code is ${masked}` }, valid_from: null, confidence: 0.9 },
      { subject: { kind: "principal", name: "owner" }, predicate: "owns", object: { literal: "4242 4242 4242 4242" }, statement: "The owner's card number is 4242 4242 4242 4242.",
        quote: { episode: line, text: "I live in Antwerp" }, valid_from: null, confidence: 0.9 },
      { subject: { kind: "principal", name: "owner" }, predicate: "lives_in", object: { literal: "Antwerp" }, statement: "The owner lives in Antwerp.",
        quote: { episode: line, text: "I live in Antwerp" }, valid_from: null, confidence: 0.9, terms: ["home", "sk_live_FAKEFAKE51Hx0aQ2ZpX9rT"] },
    ] };
    const result = await extractEpisodes({ db: hdb.db, store, call: async (prompt) => { prompts.push(prompt); return extractionAnswer(answer.facts); } }, { episodeIds: [line] });
    expect(result.report).toMatchObject({ accepted: 0, rejected: { never_save: 3 } });
    expect(hdb.db.prepare("SELECT count(*) AS n FROM fact").get()).toEqual({ n: 0 });
    expect(prompts[0]).toContain("Never record a password, a door, alarm or PIN code, an API key or token, a card or bank number, or a government id");
  });
});
