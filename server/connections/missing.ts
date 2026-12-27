// An app of a bot that cannot be used in a turn. The turn goes on without it,
// on every engine: these are the words for the bot, and for the person.

/** `sign-in`: it wants a sign-in or another key. `unreachable`: it did not
 * start, or could not be reached. `tools`: its list of tools is of no use. */
export interface MissingApp {
  name: string;
  why: "sign-in" | "unreachable" | "tools";
}

const namesOf = (apps: readonly MissingApp[]) => apps.map(({ name }) => `"${name}"`).join(", ");

/** Part of the turn's instructions. An engine with a session of its own may
 * read it once and keep it until it changes, so it does not speak of one turn. */
export function missingAppsPrompt(missing: readonly MissingApp[]): string {
  if (!missing.length) return "";
  return ` Missing apps: ${namesOf(missing)}. The user added ${missing.length === 1 ? "this app" : "these apps"} for you, but Hattera cannot `
    + `use ${missing.length === 1 ? "it" : "them"} at present, so you have none of ${missing.length === 1 ? "its" : "their"} tools. Do the rest of the work. `
    + "Do not act as if you had used a missing app, and do not make up what it would have said. If the request needs one, say which one is missing; the user has been told what to do about it.";
}

/** Shown in the chat while a turn waits for its apps to open. */
export function openingApps(names: readonly string[]): { name: string; spoken: string } {
  const words = `Waiting for ${names.join(", ")} to answer`;
  return { name: words, spoken: words };
}

const WHY: Record<MissingApp["why"], string> = {
  "sign-in": "did not accept Hattera without a new sign-in or key. Open Plugins → MCP servers and set it there.",
  unreachable: "did not start or could not be reached. Open Plugins → MCP servers and use Test there to see why.",
  tools: "gave no list of tools that this bot's model can use. Open Plugins → MCP servers and use Test there to see them.",
};

/** Shown in the chat. */
export function missingAppsNotice(missing: readonly MissingApp[]): string {
  const said = (Object.keys(WHY) as MissingApp["why"][]).flatMap((why) => {
    const apps = missing.filter((app) => app.why === why);
    return apps.length ? [`${namesOf(apps)} ${WHY[why]}`] : [];
  });
  return `The bot works without ${missing.length === 1 ? "an app" : `${missing.length} apps`}: ${said.join(" ")}`;
}
