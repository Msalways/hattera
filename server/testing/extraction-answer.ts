// Test helper: an extraction reply in the compact form the prompt asks for
// (extract-prompt.ts), written from facts in the parsed shape (AnswerFact),
// so a test reads as the fact it means. Kept beside the other in-process
// test helpers; never used by Hattera itself.
interface EntityRef { kind: string; name: string }
export interface ScriptedFact {
  subject: EntityRef;
  predicate: string;
  object: EntityRef | { literal: string };
  statement: string;
  quote: { episode: number; text: string };
  valid_from?: string | null;
  confidence: number;
  terms?: string[];
  scope?: string;
  sensitivity?: string;
}

/** One fact in the reply's compact form. */
export function compactFact(fact: ScriptedFact): Record<string, unknown> {
  return {
    s: `${fact.subject.kind}:${fact.subject.name}`, p: fact.predicate,
    ...("literal" in fact.object ? { v: fact.object.literal } : { o: `${fact.object.kind}:${fact.object.name}` }),
    st: fact.statement, q: [fact.quote.episode, fact.quote.text],
    ...(fact.valid_from ? { from: fact.valid_from } : {}),
    c: fact.confidence,
    ...(fact.terms ? { t: fact.terms } : {}),
    ...(fact.scope ? { sc: fact.scope } : {}),
    ...(fact.sensitivity ? { sens: fact.sensitivity } : {}),
  };
}

/** The whole reply: one fact per line, as models write it. */
export function extractionAnswer(facts: readonly ScriptedFact[]): string {
  return `{"facts": [\n${facts.map((fact) => JSON.stringify(compactFact(fact))).join(",\n")}\n]}`;
}
