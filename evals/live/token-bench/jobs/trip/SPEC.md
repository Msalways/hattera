# Trip splitter

A small web app that splits the costs of a trip. Plain Node 24, ES modules, no
packages to install. Money is always a whole number of cents.

## src/money.js

- `parseAmount(text)` returns cents: "12" is 1200, "12.5" and "12.50" are 1250,
  "$1,234.50" is 123450. Spaces around the text are ignored. Anything else, also
  empty text, a negative amount or more than two decimals, throws an Error whose
  message starts with "Invalid amount".
- `formatAmount(cents)` returns text: 123450 is "$1,234.50", -5 is "-$0.05".

## src/store.js

`openStore(file)` returns an object with the methods below. Everything is saved
in that JSON file after every change, so opening the file again shows the same
data. A file that does not exist is an empty store.

- `listTrips()` returns `[{ id, name }]`, oldest first.
- `createTrip({ name, people })` returns the trip:
  `{ id, name, people, expenses: [] }`. The name is not empty; people are 2 to 10
  different names, none empty. Otherwise it throws an Error starting with
  "Invalid trip".
- `getTrip(id)` returns the trip, or null.
- `addExpense(tripId, { description, paidBy, cents, sharedBy })` returns the
  expense with an id. cents is a positive whole number; paidBy and everyone in
  sharedBy are people of the trip; sharedBy is not empty and names nobody twice.
  Without sharedBy, everyone shares. Otherwise it throws an Error starting with
  "Invalid expense", or "Unknown trip" when there is no such trip.

## src/settle.js

- `splitShares(cents, people)` returns `{ person: cents }`: equal shares, where
  the cents left over go one each to the first people in the list. The shares
  always add up to the amount.
- `balances(trip)` returns `{ person: cents }` for everyone in the trip: what they
  paid minus their shares.
- `settle(balances)` returns payments `[{ from, to, cents }]` that bring every
  balance to zero with the smallest possible number of payments. Matching the
  largest debt with the largest credit does not always give the smallest number.
  Ten people must take less than a second.

## src/server.js

`createApp({ file })` returns a `http.Server` that is not listening yet.

| Request | Answer |
|---|---|
| `GET /api/trips` | 200, the list |
| `POST /api/trips` with `{ name, people }` | 201, the trip |
| `GET /api/trips/:id` | 200, the trip |
| `POST /api/trips/:id/expenses` with `{ description, paidBy, amount, sharedBy? }` | 201, the expense; amount is text such as "12.50" |
| `GET /api/trips/:id/settlement` | 200, `{ balances, payments }` |
| `GET /` | 200, an HTML page that lists the trips and has a form to add one |

Bad input, also a body that is not JSON, answers 400 with `{ error }`. An
unknown trip or path answers 404 with `{ error }`. Names on the page are escaped.
`node src/server.js` listens on PORT, or 3000, and keeps its data in trips.json.

## Also

A README that says how to run it and use the API, and tests for every module
that `npm test` runs.
