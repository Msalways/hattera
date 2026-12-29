# Team notebook

A small web app where a team keeps pages, sheets and repeating events. Plain
Node 24, ES modules, no packages to install. The modules in src do not import
each other; only src/server.js uses them all.

## src/csv.js

- `parseCsv(text)` returns the rows, each a list of texts. Commas separate
  fields; `\n` or `\r\n` ends a row. A field in double quotes may hold commas,
  line breaks, and `""` for one double quote. A line break at the very end adds
  no row, and empty text is `[]`. A quote that is never closed throws an Error
  starting with "Invalid CSV".
- `formatCsv(rows)` returns the text: rows joined with `\n`, none after the last.
  A field is quoted only when it holds a comma, a double quote or a line break.

## src/pages.js

`openPages(file)` returns an object with the methods below. Everything is saved
in that JSON file after every change, so opening the file again shows the same
data. A file that does not exist is an empty notebook.

- `create({ title, text })` returns the page: `{ id, title, text, version: 1 }`.
  The title is not empty and no other page has it, ignoring case; the text is a
  string and may be empty. Otherwise it throws an Error starting with
  "Invalid page".
- `list()` returns `[{ id, title, version }]`, sorted by title, ignoring case.
- `get(id, version)` returns the page as it was in that version, or as it is now
  without one. It returns null when there is no such page or version.
- `save(id, { text, basedOn })` adds a version and returns the page. basedOn is
  the version the writer started from: when it is not the newest, the page stays
  as it is and an Error starting with "Conflict" is thrown. Text equal to the
  newest version adds no version.
- `history(id)` returns `[{ version, at }]`, oldest first; at is an ISO time.
- `restore(id, version)` makes the text of that version the newest one, as save
  does, and returns the page.

An id that is not there throws an Error starting with "Unknown page" in save,
history and restore; so does a version that is not there in restore.

## src/diff.js

`diffLines(before, after)` returns `[{ type, line }]` in order, where type is
"same", "remove" or "add". The same and removed lines together are before; the
same and added lines are after. It uses the smallest possible number of removed
and added lines. Where lines were replaced, the removed ones come before the
added ones. Lines are separated by `\n`, so empty text is one empty line. Two
texts of 2,000 lines take less than two seconds.

## src/search.js

`createIndex()` returns an object with these methods:

- `put(id, { title, text })` adds a page or replaces it; `remove(id)` takes it out.
- `search(query)` returns `[{ id, score }]`, the highest score first; equal scores
  are ordered by id.

A word is a run of letters and digits of any language, and case is ignored. A
query has parts separated by spaces: `word`; `"some words"`, which stand next to
each other in that order, in the title or in the text; `start*`, any word that
starts so; and `-word`, which must not be there. A page is found when every part
is in it and no excluded word is. A query without a part to find finds nothing.

The score adds up, for every part to find, how often it is in the text plus five
times how often it is in the title.

## src/template.js

`render(template, data)` returns text.

- `{{name}}` is the value with `& < > " '` written as `&amp; &lt; &gt; &quot;
  &#39;`; `{{{name}}}` is the value as it is. A name may be a path, `a.b.c`. Only an
  object's own properties count. A value that is missing or null is empty text.
- `{{#if path}} … {{else}} … {{/if}}`. Missing, null, false, 0, empty text and an
  empty list count as no. The else part is optional.
- `{{#each path}} … {{else}} … {{/each}}` repeats for each item of a list. In it,
  `{{this}}` is the item, `{{@index}}` its place from 0, and a name is looked up in
  the item first, then outside. The else part, if any, is for a list that is
  empty or missing.
- Filters: `{{name | upper}}`, `lower`, `trim` and `default "text"`, which is used
  when the value is missing, null or empty text. They can follow each other:
  `{{name | trim | default "nobody"}}`. Escaping comes last.
- Blocks nest. A block that is not closed, a closing tag that does not fit, and
  an unknown filter throw an Error starting with `Template error on line N:`,
  where N is the line of the tag that is wrong, counted from 1. For a block that
  is not closed that is its opening tag.

## src/sheet.js

`evaluate(cells)` takes `{ A1: "3", B1: "=A1*2" }` and returns the value of each of
these cells: `{ A1: 3, B1: 6 }`.

- A cell that holds a number is that number, a cell that starts with `=` is a
  formula, and anything else is its own text.
- A formula has numbers, `"text"`, cell names in upper or lower case,
  parentheses, and these operators, from the strongest: minus in front of a
  value, `^`, `* /`, `+ -`, `&` (joins texts), and `= <> < <= > >=`, which give true
  or false. Operators of one strength go from left to right. So `=-2^2` is 4 and
  `=2^3^2` is 64.
- `SUM`, `AVG`, `MIN`, `MAX` and `COUNT` take values and ranges such as `A1:B3`. Text
  and empty cells in a range are skipped. Of no numbers at all, AVG is
  `#DIV/0!` and the others are 0.
- `IF(test, then, otherwise)` works out only the part it needs.
- An empty cell is 0 in arithmetic and empty text for `&`.
- Errors are values: `#DIV/0!`; `#VALUE!` for arithmetic with text; `#NAME?` for an
  unknown function; `#CYCLE!` for a cell that depends on itself, directly or
  through others; `#ERROR!` for a formula that cannot be read. A formula that
  uses a cell with an error has that same error.
- A chain of 1,000 cells, each one more than the cell before, works.

## src/repeat.js

`occurrences(event, from, to)` returns the dates of a repeating event from `from`
to `to`, both included, in order. All dates are texts such as "2026-03-31".

An event is `{ start, every, interval, weekdays, count, until, except }`. Only
start and every are needed.

- every is "day", "week", "month" or "year"; interval 2 is every second one, and 1
  is the default. No occurrence is before start.
- weekdays, for "week" only, is a list of "MO", "TU", "WE", "TH", "FR", "SA", "SU".
  Without it the event is on the weekday of start. Weeks begin on Monday, and
  interval counts from the week of start.
- "month" is on the day of the month of start, and "year" on its day and month. A
  month or year without that day is skipped.
- count is how many occurrences there are in all, counted from start, also those
  before from and those in except. until is the last date possible.
- except is a list of dates that are left out.
- A date that does not exist, an unknown every or weekday, and an interval or
  count that is not a positive whole number throw an Error starting with
  "Invalid event".
- An event that began 100 years ago takes less than a second.

## src/server.js

`createApp({ file })` returns a `http.Server` that is not listening yet.

| Request | Answer |
|---|---|
| `GET /api/pages` | 200, the list |
| `POST /api/pages` with `{ title, text }` | 201, the page |
| `GET /api/pages/:id`, also with `?version=1` | 200, the page |
| `PUT /api/pages/:id` with `{ text, basedOn }` | 200, the page; 409 on a conflict |
| `GET /api/pages/:id/diff?from=1&to=2` | 200, `{ changes }`, as diffLines gives them |
| `GET /api/search?q=words` | 200, `[{ id, title, score }]`, also for pages from an earlier start |
| `POST /api/render` with `{ template, data }` | 200, `{ text }` |
| `POST /api/sheet` with `{ csv }` | 200, `{ cells }`, the values. The first field is A1; empty fields are left out |
| `POST /api/occurrences` with `{ event, from, to }` | 200, `{ dates }` |
| `GET /` | 200, an HTML page that lists the pages and has a form to add one |

Bad input, also a body that is not JSON, answers 400 with `{ error }`. An
unknown page, version or path answers 404 with `{ error }`, and a conflict 409
with `{ error }`. Titles on the HTML page are escaped. `node src/server.js` listens
on PORT, or 3000, and keeps its data in notebook.json.

## Also

A README that says how to run it and use the API, and tests for every module
that `npm test` runs.
