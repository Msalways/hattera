# What Hattera costs, measured

The figures behind the README, including the ones where Hattera does worse.
There are three tests. Two ran with real models. One counts the size of what is
sent, with no model at all, and is an estimate.

**Prices are list prices** of 1 January 2027, calculated from the engines' own
records. On a subscription you pay with your plan's limit instead.

| Per million tokens | New input | Read from the cache | Output |
| --- | --- | --- | --- |
| Opus 5.6 | $4.00 | $0.20 | $20.00 |
| Sonnet 5.6 | $2.00 | $0.10 | $10.00 |
| Haiku 5.5 | $0.10 | $0.01 | $0.50 |

Text stored in the cache costs more than new input: 1.25 times as much for five
minutes, twice as much for an hour.

| Job | Single agent | Hattera team | Found only by the team |
| --- | --- | --- | --- |
| Rename a function everywhere | $0.06 | $0.26 | nothing |
| Add a search that ignores accents | $0.12 | $0.59 | nothing |
| Find the cheapest way to use vouchers | $0.32 | $1.51 | nothing |
| Build a larger app, then change it | $1.00 | $6.57, and $8.61 and $11.49 in newer runs | two bugs, in the first of these runs |

Each row is explained below, with the models and the limits of the test.

## 1. Small jobs, one agent against a team

1 January 2027, Claude models only, in a closed Linux container. Each result was
scored by hidden checks the bots never saw.

- **Claude Code alone:** one chat, Opus 5.6.
- **Team:** a lead on Opus 5.6, a builder and a checker. Hattera picked the model
  for those two by how hard the work was: Opus, Sonnet 5.6 or Haiku 5.5.

| Job | Alone: price | Time | Team: price | Time |
| --- | --- | --- | --- | --- |
| Rename a function everywhere | $0.07, $0.06 | 12 s, 11 s | $0.27, $0.25 | 89 s, 78 s |
| Add a search that ignores accents and capitals | $0.12, $0.12 | 29 s, 27 s | $0.66, $0.53 | 121 s, 117 s |
| Find the cheapest way to use a set of vouchers | $0.32 | 95 s | $1.51, and one run stopped unfinished at $2.04 | 383 s, 510 s |
| Choose a venue from three offers with small print | not run | | $0.45, $0.43 | 96 s, 89 s |
| Rewrite a long notice, short and friendly | not run | | $0.31, $0.29 | 99 s, 106 s |

- **Every finished run passed all its hidden checks,** on both sides.
- **On these jobs the team costs four to five times as much.** Each bot has to read
  itself in, and the lead reads along.
- **One team run did not finish.** The test stops a run at $2, and this one passed it.
- These team runs are of the newest version tried with real models. What came after
  it, the smaller start in test 3, is not in them.
- Hattera's one-time permission check is left out. It cost $0.04 to $0.09.

### Does choosing the model by difficulty save money?

**Not by itself.** On one and the same earlier version:

| Job | Runs | Every bot on Opus | Model picked by difficulty |
| --- | --- | --- | --- |
| Rename | 2 and 2 | $0.50 | $0.51 |
| Search | 2 and 5 | $0.71 | $0.73 |
| Discount codes | 1 and 1 | $0.74 | $0.79 |
| Vouchers | 1 and 1 | $1.61 | $1.69 |

The small model's search came back for a fix in four of five runs. In the fifth, the
lead was 62% of the price, the checker 35% and the builder 3%: picking a cheaper
builder saves little. Claude Code alone did the discount codes for $0.11.

### The job in the README's picture

One of those search runs, on an earlier version: lead on Opus 5.6, builder on Haiku
5.5, checker on Sonnet 5.6. It took 195 seconds and cost $0.58. For the picture its
words and code were played back in the current app by a scripted model. Only the
lead's name was changed.

The checker found that Greek words could be missed, because the letter sigma is
written differently at the end of a word. Our hidden checks do not test that. We
tried it afterwards on every search result we kept:

| | Finds the Greek words |
| --- | --- |
| Opus 5.6 alone | 2 of 2 |
| Teams, all versions and ways of picking a model | 12 of 15 |

So the check helped in this run, and in three others the same slip got past it.

### Did the changes since then help?

Five jobs, two runs each, before and after the changes to difficulty levels, job
records, helpers and checks.

| | Before | After |
| --- | --- | --- |
| Tokens sent, ten runs | 4.46M | 3.61M (19% fewer) |
| Price, ten runs | $5.91 | $6.74 (14% more) |
| Work sent back by a check | 1 | 0 |
| Finished, and right | 10 of 10 | 9 of 9, and one stopped at the limit |

Fewer tokens, and still dearer: work where a mistake can go unseen now goes to a
stronger model, and the unfinished run alone is $2.04 of it. By job the average went
from $0.29 to $0.26 for the rename, $0.47 to $0.59 for the search, $0.32 to $0.44
for the venue, $0.39 to $0.30 for the notice and $1.48 to $1.78 for the vouchers.

## 2. A larger app, built and then changed

A team notebook: seven modules and a server, from a spec, and then a change to it.
The method and all figures are in
[the token benchmark](../evals/live/token-bench/README.md), and you can run it
yourself with your own accounts.

| | Claude Code alone | Team, routing off | Team, routing on |
| --- | --- | --- | --- |
| Runs, and their date | 1, 29 December | 1, 29 December | 2, 30 and 31 December |
| Models | Sonnet 5.6 | Sonnet 5.6 | Sonnet 5.6 and Opus 5.6 |
| Hidden checks | 27 of 27, 37 of 37 | 27 of 27, 37 of 37 | 27 of 27, 37 of 37, both runs |
| All tokens | 0.87M | 10.75M | 3.51M and 6.55M |
| At list prices, one-hour cache | $1.00 | $5.67 | $8.61 and $11.49 |

- **Routing cut the tokens by 39 and 67%, and raised the price** to about 1.5 and 2
  times, because Opus did the hard work and every check.
- **The runs are of different versions.** The one without routing is older, and its
  bots had shorter instructions. So not all of the difference comes from routing.
- **The team's reviews found faults that the hidden checks do not cover.** Tried on
  the finished apps, three such cases went wrong in the app one agent had built
  alone, and right in the two team apps of that day. The cases come from the team's
  own reviews, so they favour the team, and it is one run of each.
- **The README compares the first two columns:** the same model, alone and in a team,
  with those three cases. The team used about 12 times the tokens for it, and $5.67
  against $1.00.
- **The cases were found in a third run,** not in this table: the one with
  routing on of 29 December. It used 6.64M tokens,
  $6.57 at the same prices. That is 38% fewer tokens than the team without routing of
  the same day, and a price 16% higher. 4.2M fewer tokens were read again. Whether
  the choice of models saved any is not known, since chats are shorter with routing on.
- **A harder test of merging found no difference** between the newest team runs and
  Claude Code alone: none of 124,096 generated merges was silently wrong in either.
  That run of 29 December had 45 wrong ones. Its last two reviews ran on Haiku 5.5.
  Since 30 December a review gets the level of the work it checks.

## 3. The size of what is sent

Before a bot reads your question, it is sent its instructions and its tools, and
again at every step. This counts that for one simple question. A stand-in answers,
so there is no bill. **Tokens are estimated as characters divided by four.**

| Engine | Before | Now | |
| --- | --- | --- | --- |
| Claude Code | 27,832 | 11,605 | 58% smaller |
| Codex | 25,170 | 15,452 | 39% smaller |
| OpenCode | 27,645 | 16,247 | 41% smaller |
| API engine | 15,772 | 7,052 | 55% smaller |

"Before" is Hattera just before this series of changes, "now" is with all of them.
Claude Code without Hattera sends about 12,850 for the same question.

**A bill falls by much less.** Most of this text is read from the cache, at a
tenth to a twentieth of the price, and answers cost the same as before. What the last
step saves in money has not been measured.

Ten engines keep their own copy of some tools, because we found no switch to turn
them off: Grok, Gemini, Kimi, Droid, Cursor, Qwen, Hermes, Cline, Antigravity and
custom ACP engines. They save less.

## What none of this shows

- **Other providers.** Every paid run used Claude models. Mixed teams are what Hattera
  is for, and they have not been measured. Setup E of the
  [token benchmark](../evals/live/token-bench/README.md) mixes Claude, Codex and
  OpenCode. If you run it on your own plans, please
  [share what you find](https://github.com/Msalways/hattera/issues).
- **Certainty.** One or two runs of each job give a direction, no proof. Two runs of
  the same setup differed by nearly double.
- **Long use.** Long chats, rooms and large code bases are not covered.
- **Time.** Seconds depend on the computer and on the provider's load that day.

The script and raw results of the small jobs are not in this repository yet, so only
the larger app can be repeated from here.
