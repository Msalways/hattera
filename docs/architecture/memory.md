# Memory

Hattera has two memory systems. **The default is Markdown notes**: each bot has a folder with `MEMORY.md` and topic files. The second, **the knowledge store**, keeps facts with their sources in `hattera.db` and is off until you turn it on in `config.json`.

The notes are tied to the bot, not to the engine, so a change of model or engine leaves them in place. Background work keeps them in shape because a fact said in passing would otherwise stay in one chat unless the bot chose to write it down.

This page is about the code. For what you see and can change, read the [memory guide](../memory.md).

## Which one is running

| `features` in `config.json` | What happens |
| --- | --- |
| Nothing set (default) | Notes only |
| `routingSpine` and `knowledge` | Notes work as before and fill the prompts. The store also learns from chats in the background, but no bot reads it |
| `routingSpine`, `knowledge` and `knowledgeMemory` | The store takes over. The notes stay on disk, but are no longer loaded, recalled or added to |

The checks are `knowledgeEnabled` and `knowledgeMemorySwitched` in [`server/config.ts`](../../server/config.ts). The first needs model routing, switched on for everyone or for at least one team. The store is set up when the server starts, so turning it on needs a restart.

Each bot also has its own **Memory** switch. With it off, a bot gets no notes, and after the switch to the store no pinned index, no knowledge tools and no matching facts in a brief, not even ones the lead names. It works as a bot with Memory off does without the store. Your standing rules still come with delegated work.

## The whole path

```mermaid
flowchart TB
    notes[("<b>Notes</b><br/>MEMORY.md, topics")] --> load["Load and recall"]
    load --> turn["Turn on the engine"]
    turn -->|"memory_update"| notes
    turn --> journal["Journal<br/>at turn end"]
    turn --> capture["Capture and organize<br/>when the chat is quiet"]
    capture --> notes
    tidy["Nightly tidy-up"] --> notes
    tidy --> archive["memory/archive.md"]
    turn -.->|"knowledge"| episodes["Episodes<br/>who said what"]
    episodes -.-> facts[("<b>Facts</b><br/>hattera.db")]
    facts -.->|"knowledgeMemory"| index["Pinned index<br/>and tools"]
    index -.-> turn
    classDef accent stroke:#c2453b,stroke-width:2px
    class notes,facts accent
```

Solid lines are the default. Dotted lines need the switch named on them.

## Step by step: the notes (default)

1. **Load.** Each turn's system prompt gets the first 200 lines or 24,000 bytes of `MEMORY.md`, whichever cuts first. Entries past their `until` day are left out. Topic files are only listed by name, title and other words, up to 40 topics or 2,000 characters. [`server/workspace.ts`](../../server/workspace.ts), [`server/memory-topics.ts`](../../server/memory-topics.ts)
2. **Recall.** The message is matched by words, with no model call, against the topic files. In a one-to-one turn that the person started, the bot's other conversations are searched too. At most four notes and four passages, 6,000 characters in all, go in front of the message. They are not put in the system prompt, because its changing half is sent again whole whenever any part of it changes. [`server/recall.ts`](../../server/recall.ts)
3. **Write during the turn.** `memory_update` adds, replaces, strikes through or removes one entry of at most 1,000 characters and 20 lines. If the file would then pass what loads, dated entries move to `memory/archive.md`: struck ones first, then expired ones, then the oldest. Lines without a date, and live entries about health and safety, stay. `updateMemory` in [`server/workspace.ts`](../../server/workspace.ts)
4. **Journal.** An engine's own file tools give no signal when they write. So the server compares every memory file with the last text it saw, once at the start of the turn and once at the end. A change found at the start is recorded as yours, one found at the end as the bot's. The journal is kept outside the bot's folder, so that the bot's file tools are not pointed at its own record. [`server/memory-journal.ts`](../../server/memory-journal.ts)
5. **Wait for quiet.** A finished one-to-one turn waits until the chat has been quiet for two minutes, or until six turns are waiting. Rooms, failed turns, routine runs and turns started by another bot are skipped. At a normal shutdown the waiting turns are saved as ids, without text, and read back from the chat at the next start. `CaptureBuffer` in [`server/memory-capture.ts`](../../server/memory-capture.ts), wired in [`server/runtime.ts`](../../server/runtime.ts)
6. **Capture.** One model call without tools reads those turns beside the notes and proposes at most eight facts. Facts below 0.6 confidence are dropped, and so are facts already written down. "Already written" is a narrow match that keeps signs, symbols and case, because losing a distinct fact is worse than keeping two wordings of one. Core facts go to `MEMORY.md`, detail to a topic file, and lasting facts about you to **About me**. [`server/memory-upkeep.ts`](../../server/memory-upkeep.ts), [`server/memory-entries.ts`](../../server/memory-entries.ts), [`server/profile-learned.ts`](../../server/profile-learned.ts)
7. **Organize.** A second call looks at up to 60 entries of `MEMORY.md` that were not judged before and moves at most 20 into topic files. Entries about health and safety are never offered. If the file changed while the model was answering, nothing moves. [`server/memory-organize.ts`](../../server/memory-organize.ts)
8. **Tidy up.** Once a day after 03:00, when the bot is not working, expired entries move to the archive and exact duplicates are merged. Then one call looks for entries in `MEMORY.md` that cannot both be true, and the losing one is struck through, not deleted. This step needs five entries and changes at most a fifth of them in one pass. [`server/memory-tidy.ts`](../../server/memory-tidy.ts)
9. **Undo.** Each change by capture, organizing or tidying is a journal row with the earlier text. Undo writes that text back and adds a row of its own. `revertMemoryChange` in [`server/memory-journal.ts`](../../server/memory-journal.ts)

Every model call in steps 6 to 8 has 60 seconds. With model routing off, it runs on the bot's own engine. While routing runs, the router picks the model, so the text can go to another of your accounts than the one the bot uses. Without an engine that can make such a call, only the expiry and duplicate steps run.

## Step by step: the knowledge store (opt-in)

1. **Import.** When the store is first on, the old notes are read once and kept as episodes marked as old notes. No fact is made from them, and the files are not changed. [`server/knowledge/import-legacy.ts`](../../server/knowledge/import-legacy.ts)
2. **Keep what was said.** A finished one-to-one turn becomes two episodes: the person's message and the bot's reply. They are kept apart so that a sentence only the bot said is never read as the person's words. Passwords, keys, card numbers and the like are masked before the text is saved. [`server/knowledge/episodes.ts`](../../server/knowledge/episodes.ts), [`server/knowledge/never-save.ts`](../../server/knowledge/never-save.ts)
3. **Queue.** When the chat has been quiet for the same two minutes, its episodes become one job. A batch with only "ok" or "thanks" from the person is skipped. One job runs at a time, with three attempts. Once paid models have used 200,000 tokens in a day, the next paid job waits for the following day. Free models are not counted. [`server/knowledge/jobs.ts`](../../server/knowledge/jobs.ts)
4. **Extract.** The router picks a model for one call that proposes facts. Code then checks each one: the quote must be found word for word in its episode, the kind of fact must be a known one, and a fact about you must quote your own words. What fails is dropped, and the reason is recorded without the fact's words. [`server/knowledge/extract.ts`](../../server/knowledge/extract.ts), [`server/knowledge/extract-route.ts`](../../server/knowledge/extract-route.ts)
5. **File.** Names are matched to known people, projects and things without a model call. An ordinary fact is in use at once and also waits in the review list. A sensitive one, such as health, is only proposed: it cannot be pinned until you accept it. [`server/knowledge/resolve.ts`](../../server/knowledge/resolve.ts), [`server/knowledge/review.ts`](../../server/knowledge/review.ts)
6. **Compare with what is known.** If a new fact may change an older one, a second call decides: replace it, keep both, or unsure. A replaced fact gets an end date and stays as history. Unsure keeps both and asks you. [`server/knowledge/conflicts.ts`](../../server/knowledge/conflicts.ts)
7. **Pin.** With `knowledgeMemory` on, a session starts with a short index of facts instead of `MEMORY.md` and About me. Its limit depends on the bot's role: in your own chats, 500 tokens for a lead, 400 for a general bot and 150 for a coding role. The index stays the same until the chat is rewound or compacted, or starts to work in another project. A later change arrives as one `memory_changed` line in front of your next message. [`server/knowledge/pinned.ts`](../../server/knowledge/pinned.ts)
8. **Look up.** The bot gets `knowledge_search`, `knowledge_get` and `knowledge_note` in place of `memory_update`, `memory_log`, `session_search` and `propose_team_memory`. Search joins a word search with the facts one or two links away from the names in the question, and says so when the evidence is weak. Each lookup leaves a receipt of what was found and served. [`server/knowledge/tools.ts`](../../server/knowledge/tools.ts), [`server/knowledge/retrieve.ts`](../../server/knowledge/retrieve.ts)
9. **Hand over.** When a lead delegates work, the brief carries your standing rules word for word and, for most roles, a section of matching facts. [`server/knowledge/envelope.ts`](../../server/knowledge/envelope.ts)

## The life of a fact

```mermaid
flowchart LR
    said["Words in an episode"] --> check{"Checks"}
    check -->|"fails"| dropped["Dropped,<br/>reason kept"]
    check -->|"ordinary"| active["<b>In use</b>"]
    check -->|"sensitive<br/>or unclear rule"| held["Held for you"]
    held -->|"accept"| active
    held -->|"reject"| out["Retracted,<br/>not learned again"]
    active -->|"newer fact or<br/>your edit"| old["Replaced,<br/>kept as history"]
    active -->|"retract"| out
    classDef accent stroke:#c2453b,stroke-width:2px
    class active accent
```

Your edit becomes a fact of its own that replaces the old one. A privacy delete is separate: it removes the words of a fact and of the episodes it came from. It does not reach the Markdown notes, the chat history or earlier backups. [`server/knowledge/corrections.ts`](../../server/knowledge/corrections.ts)

## What is where

| Part | File | Test |
| --- | --- | --- |
| Loading, `memory_update`, size rule | [`server/workspace.ts`](../../server/workspace.ts) | [`server/workspace.test.ts`](../../server/workspace.test.ts) |
| Recall before a turn | [`server/recall.ts`](../../server/recall.ts) | [`server/recall.test.ts`](../../server/recall.test.ts) |
| Entry format and "same fact" | [`server/memory-entries.ts`](../../server/memory-entries.ts) | [`server/memory-entries.test.ts`](../../server/memory-entries.test.ts) |
| Capture, organize, tidy-up | [`server/memory-upkeep.ts`](../../server/memory-upkeep.ts) | [`server/memory-upkeep.test.ts`](../../server/memory-upkeep.test.ts) |
| Journal and undo | [`server/memory-journal.ts`](../../server/memory-journal.ts) | [`server/memory-journal.test.ts`](../../server/memory-journal.test.ts) |
| Editing from the Memory panel | [`server/memory-store.ts`](../../server/memory-store.ts) | [`server/memory-store.test.ts`](../../server/memory-store.test.ts) |
| Episodes | [`server/knowledge/episodes.ts`](../../server/knowledge/episodes.ts) | [`server/knowledge/episodes.test.ts`](../../server/knowledge/episodes.test.ts) |
| Job queue and daily limit | [`server/knowledge/jobs.ts`](../../server/knowledge/jobs.ts) | [`server/knowledge/jobs.test.ts`](../../server/knowledge/jobs.test.ts) |
| Extraction and its checks | [`server/knowledge/extract.ts`](../../server/knowledge/extract.ts) | [`server/knowledge/extract.test.ts`](../../server/knowledge/extract.test.ts) |
| Change over time | [`server/knowledge/conflicts.ts`](../../server/knowledge/conflicts.ts) | [`server/knowledge/conflicts.test.ts`](../../server/knowledge/conflicts.test.ts) |
| Review and corrections | [`server/knowledge/corrections.ts`](../../server/knowledge/corrections.ts) | [`server/knowledge/corrections.test.ts`](../../server/knowledge/corrections.test.ts) |
| Pinned index | [`server/knowledge/pinned.ts`](../../server/knowledge/pinned.ts) | [`server/knowledge/pinned.test.ts`](../../server/knowledge/pinned.test.ts) |
| Search | [`server/knowledge/retrieve.ts`](../../server/knowledge/retrieve.ts) | [`server/knowledge/retrieve.test.ts`](../../server/knowledge/retrieve.test.ts) |
| Vector search add-on | [`server/knowledge/embeddings.ts`](../../server/knowledge/embeddings.ts) | [`server/knowledge/embeddings.test.ts`](../../server/knowledge/embeddings.test.ts) |

## Known limits

- **Recall matches words, not meaning.** A note is found when it shares a word with the message, or when its topic lists that word as another name.
- **Capture is a model's judgement.** It can miss a fact. A crash or a forced stop also loses the turns that were still waiting.
- **An entry owns only the lines that are indented under it, and a code block it opens.** Those move, expire, merge and are struck through together with it. Other lines without a date count as written by hand, and nothing moves them.
- **Contradictions are checked in `MEMORY.md` only.** Topic files get the expiry and duplicate steps.
- **Undo can be refused.** A journal row whose earlier text held a credential, or was over 512 KB, cannot be put back.
- **The store learns from one-to-one chats only,** as capture does. It needs model routing and a model that can answer one plain text call.
- **Vector search cannot be turned on in this version.** The code is there, but the list of files to download has no checksums yet, and the downloader refuses files without one. Search uses words and links between facts. [`server/knowledge/components/manifest.ts`](../../server/knowledge/components/manifest.ts)
- **Old notes do not become facts by themselves.** After the switch they are not pinned. You can ask Hattera to propose facts from them, which uses the same jobs and daily limit.
- **The store does not write back to the notes.** If you switch back, the bot has its old notes, without what the store learned in between.
- **Memory has no figure of its own** in [What we measured](../benchmarks.md).
