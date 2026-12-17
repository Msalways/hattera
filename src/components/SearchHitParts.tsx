// The two parts a message search hit shows in the sidebar's results and the
// command palette (SB4): who and where, with the bot's name kept whole before
// the conversation title gives way, and the snippet in plain words.
import { plainSnippet } from "@/lib/search-snippet";

export function SearchHitName({ name, task }: { name: string; task?: string }) {
  return (
    <>
      <span data-hit-name className="max-w-[60%] shrink-0 truncate font-medium text-ink">{name}</span>
      {task ? <span data-hit-task className="min-w-0 truncate font-normal text-ink-secondary">· {task}</span> : null}
    </>
  );
}

export function SearchHitSnippet({ hit }: { hit: { snippet: string; matchStart: number; matchLength: number } }) {
  const { before, match, after } = plainSnippet(hit);
  return <>{before}<mark className="rounded-sm bg-accent/25 px-0.5 text-ink">{match}</mark>{after}</>;
}
