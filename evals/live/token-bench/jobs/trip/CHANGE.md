# Changes

1. **Weights.** An expense may have `weights`, such as `{ "Ana": 2, "Ben": 1 }`: a
   positive whole number for each person who shares it and nobody else, or the
   expense is refused with "Invalid expense". Shares follow the weights. The cents
   left over go one each to the largest remainders; a tie goes to whoever comes
   first in the list. `splitShares(cents, people, weights)` takes them as an
   optional third argument, `addExpense` keeps them, `balances` uses them, and the
   API accepts them. Without weights nothing changes.
2. **Remove an expense.** `removeExpense(tripId, expenseId)` in the store returns
   the removed expense, or throws an Error starting with "Unknown trip" or
   "Unknown expense". `DELETE /api/trips/:id/expenses/:expenseId` answers 204, or
   404 with `{ error }`.
3. **CSV.** `GET /api/trips/:id/expenses.csv` answers 200 as text/csv: the header
   `description,paid_by,amount,shared_by`, then a row per expense. The amount is
   plain (1234.50), the names in shared_by are joined with ";". Standard CSV
   quoting, only where it is needed. Rows are separated by a newline, with none
   after the last.
4. Update the page, the README and the tests. What worked before keeps working.
