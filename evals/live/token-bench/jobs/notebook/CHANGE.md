# Changes

1. **Merge.** `merge3(base, mine, theirs)` in src/diff.js returns
   `{ text, conflicts }`. A change that only one side made is taken, and a change
   that both made in the same way is taken once. Where both changed the same
   lines in different ways, the text has the line `<<<<<<< mine`, the lines of
   mine, the line `=======`, the lines of theirs, and the line `>>>>>>> theirs`;
   conflicts is how many such places there are. `PUT /api/pages/:id` with an older
   basedOn now merges: mine is the text that was sent, theirs the newest version.
   Without conflicts the result is saved and answers 200. With conflicts nothing
   is saved, and 409 answers `{ error, merged }`, where merged is the merged text.
   `save` in src/pages.js stays as it is.
2. **Sheets.** `ROUND(value, digits)` rounds halves away from zero; `ROUND(1250, -2)` is
   1300.
   `insertRow(cells, row)` in src/sheet.js returns new cells with an empty row
   before that row: cells in that row and below move down by one, and every
   formula keeps pointing at the same cells. A range with the new row inside it
   grows. Everything else in a formula stays as it was written, also text in
   quotes.
3. **Events.** An event with every "month" may have `on: { weekday: "FR", nth: 2 }`,
   the second Friday of the month. nth is 1 to 5, or -1 for the last. A month
   without that day is skipped. Anything else in `on`, or `on` with another every,
   is an "Invalid event".
4. **Search.** A part `title:word` looks for the word in the title only.
   `search(query, { limit })` returns at most that many results, and the API takes
   it as `&limit=5`.
5. **CSV.** `parseCsv(text, { separator })` and `formatCsv(rows, { separator })` take
   another separator than the comma, such as ";" or a tab. `POST /api/sheet` takes
   it as `separator`.
6. Update the README and the tests. What worked before keeps working.
