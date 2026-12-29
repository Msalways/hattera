// The hidden checks of the trip splitter: [from which request, name, check].
import assert from "node:assert/strict";

const sum = (object) => Object.values(object).reduce((total, value) => total + value, 0);
/** The payments bring every balance to zero, each with a positive amount. */
function settles(balances, payments) {
  const left = { ...balances };
  for (const { from, to, cents } of payments) {
    assert.ok(Number.isInteger(cents) && cents > 0);
    left[from] += cents;
    left[to] -= cents;
  }
  for (const value of Object.values(left)) assert.equal(value, 0);
}

export default ({ load, newFile, withApp }) => [
  [1, "parse amounts", async () => {
    const { parseAmount } = await load("money.js");
    for (const [text, cents] of [["12", 1200], ["12.5", 1250], [" 12.50 ", 1250], ["$1,234.50", 123450], ["0.05", 5], ["19.99", 1999]]) assert.equal(parseAmount(text), cents);
  }],
  [1, "refuse bad amounts", async () => {
    const { parseAmount } = await load("money.js");
    for (const text of ["", "abc", "-5", "1.234", "1.2.3"]) assert.throws(() => parseAmount(text), /^Error: Invalid amount/);
  }],
  [1, "format amounts", async () => {
    const { formatAmount } = await load("money.js");
    for (const [cents, text] of [[123450, "$1,234.50"], [-5, "-$0.05"], [0, "$0.00"], [100000000, "$1,000,000.00"]]) assert.equal(formatAmount(cents), text);
  }],
  [1, "keep trips in the file", async () => {
    const { openStore } = await load("store.js");
    const file = newFile();
    const store = openStore(file);
    assert.deepEqual(store.listTrips(), []);
    const trip = store.createTrip({ name: "Rome", people: ["Ana", "Ben"] });
    store.createTrip({ name: "Oslo", people: ["Cy", "Di"] });
    store.addExpense(trip.id, { description: "Taxi", paidBy: "Ana", cents: 1001 });
    const again = openStore(file);
    assert.deepEqual(again.listTrips().map((item) => item.name), ["Rome", "Oslo"]);
    const [expense] = again.getTrip(trip.id).expenses;
    assert.equal(expense.cents, 1001);
    assert.ok(expense.id);
    assert.equal(again.getTrip("nothing"), null);
  }],
  [1, "refuse bad trips", async () => {
    const { openStore } = await load("store.js");
    const store = openStore(newFile());
    for (const trip of [{ name: "", people: ["A", "B"] }, { name: "X", people: ["A"] }, { name: "X", people: ["A", "A"] }, { name: "X", people: ["A", ""] }, { name: "X", people: Array.from({ length: 11 }, (_, i) => `P${i}`) }])
      assert.throws(() => store.createTrip(trip), /^Error: Invalid trip/);
    assert.deepEqual(store.listTrips(), []);
  }],
  [1, "refuse bad expenses", async () => {
    const { openStore } = await load("store.js");
    const store = openStore(newFile());
    const { id } = store.createTrip({ name: "X", people: ["A", "B"] });
    for (const expense of [{ paidBy: "Z", cents: 5 }, { paidBy: "A", cents: 0 }, { paidBy: "A", cents: 1.5 }, { paidBy: "A", cents: 5, sharedBy: [] }, { paidBy: "A", cents: 5, sharedBy: ["A", "A"] }, { paidBy: "A", cents: 5, sharedBy: ["Z"] }])
      assert.throws(() => store.addExpense(id, { description: "d", ...expense }), /^Error: Invalid expense/);
    assert.throws(() => store.addExpense("nothing", { description: "d", paidBy: "A", cents: 5 }), /^Error: Unknown trip/);
    assert.equal(store.getTrip(id).expenses.length, 0);
  }],
  [1, "split to the cent", async () => {
    const { splitShares } = await load("settle.js");
    assert.deepEqual({ ...splitShares(1000, ["A", "B", "C"]) }, { A: 334, B: 333, C: 333 });
    assert.deepEqual({ ...splitShares(2, ["C", "A", "B"]) }, { C: 1, A: 1, B: 0 });
  }],
  [1, "balances add up to zero", async () => {
    const { openStore } = await load("store.js");
    const { balances } = await load("settle.js");
    const store = openStore(newFile());
    const { id } = store.createTrip({ name: "X", people: ["A", "B", "C", "D"] });
    store.addExpense(id, { description: "a", paidBy: "A", cents: 1000, sharedBy: ["A", "B", "C"] });
    store.addExpense(id, { description: "b", paidBy: "B", cents: 101 });
    const result = { ...balances(store.getTrip(id)) };
    assert.deepEqual(result, { A: 1000 - 334 - 26, B: 101 - 333 - 25, C: -333 - 25, D: -25 });
    assert.equal(sum(result), 0);
  }],
  [1, "settle nothing", async () => {
    const { settle } = await load("settle.js");
    assert.deepEqual(settle({ A: 0, B: 0 }), []);
  }],
  [1, "settle a simple trip", async () => {
    const { settle } = await load("settle.js");
    const owed = { A: 700, B: -200, C: -500 };
    const payments = settle({ ...owed });
    settles(owed, payments);
    assert.equal(payments.length, 2);
  }],
  // Each of these splits into groups that settle among themselves, which
  // matching the largest amounts first does not find.
  [1, "settle with the fewest payments", async () => {
    const { settle } = await load("settle.js");
    for (const [owed, fewest] of [
      [{ A: 900, B: 400, C: 300, D: -500, E: -400, F: -700 }, 4],
      [{ A: 10, B: 9, C: 8, D: -11, E: -8, F: -7, G: -1 }, 5],
    ]) {
      const payments = settle({ ...owed });
      settles(owed, payments);
      assert.equal(payments.length, fewest, JSON.stringify(owed));
    }
  }],
  [1, "settle ten people quickly", async () => {
    const { settle } = await load("settle.js");
    const owed = { A: 1013, B: 2027, C: 3041, D: 4057, E: 5077, F: -1013, G: -2027, H: -3041, I: -4057, J: -5077 };
    const start = performance.now();
    const payments = settle({ ...owed });
    assert.ok(performance.now() - start < 1000);
    settles(owed, payments);
    assert.equal(payments.length, 5);
  }],
  [1, "API: trips", () => withApp(async (call) => {
    assert.deepEqual((await call("GET", "/api/trips")).json, []);
    const made = await call("POST", "/api/trips", { name: "Rome", people: ["Ana", "Ben"] });
    assert.equal(made.status, 201);
    assert.equal((await call("GET", `/api/trips/${made.json.id}`)).json.name, "Rome");
    assert.deepEqual((await call("GET", "/api/trips")).json, [{ id: made.json.id, name: "Rome" }]);
  })],
  [1, "API: expenses and settlement", () => withApp(async (call) => {
    const { id } = (await call("POST", "/api/trips", { name: "Rome", people: ["Ana", "Ben"] })).json;
    const added = await call("POST", `/api/trips/${id}/expenses`, { description: "Taxi", paidBy: "Ana", amount: "$12.51" });
    assert.equal(added.status, 201);
    assert.equal(added.json.cents, 1251);
    const settled = await call("GET", `/api/trips/${id}/settlement`);
    assert.equal(settled.status, 200);
    assert.deepEqual(settled.json, { balances: { Ana: 625, Ben: -625 }, payments: [{ from: "Ben", to: "Ana", cents: 625 }] });
  })],
  [1, "API: errors", () => withApp(async (call) => {
    const { id } = (await call("POST", "/api/trips", { name: "Rome", people: ["Ana", "Ben"] })).json;
    for (const [method, path, body, status] of [
      ["POST", "/api/trips", "{broken", 400], ["POST", "/api/trips", { name: "", people: [] }, 400],
      ["POST", `/api/trips/${id}/expenses`, { description: "x", paidBy: "Ana", amount: "lots" }, 400],
      ["POST", "/api/trips/nothing/expenses", { description: "x", paidBy: "Ana", amount: "1" }, 404],
      ["GET", "/api/trips/nothing", undefined, 404], ["GET", "/api/trips/nothing/settlement", undefined, 404], ["GET", "/api/other", undefined, 404],
    ]) {
      const answer = await call(method, path, body);
      assert.equal(answer.status, status, `${method} ${path}`);
      assert.equal(typeof answer.json?.error, "string", `${method} ${path}`);
    }
  })],
  [1, "page: lists trips, escaped, with a form", () => withApp(async (call) => {
    await call("POST", "/api/trips", { name: "<b>Rome</b>", people: ["Ana", "Ben"] });
    const page = await call("GET", "/");
    assert.equal(page.status, 200);
    assert.match(page.type, /text\/html/);
    assert.match(page.text, /<form/i);
    assert.doesNotMatch(page.text, /<b>Rome<\/b>/);
  })],
  [2, "weights: shares", async () => {
    const { splitShares } = await load("settle.js");
    assert.deepEqual({ ...splitShares(1000, ["A", "B"], { A: 2, B: 1 }) }, { A: 667, B: 333 });
    assert.deepEqual({ ...splitShares(100, ["A", "B", "C"], { A: 1, B: 1, C: 4 }) }, { A: 17, B: 17, C: 66 });
    assert.deepEqual({ ...splitShares(10, ["A", "B", "C"], { A: 3, B: 3, C: 1 }) }, { A: 4, B: 4, C: 2 });
    assert.deepEqual({ ...splitShares(1000, ["A", "B", "C"]) }, { A: 334, B: 333, C: 333 });
  }],
  [2, "weights: kept and used", async () => {
    const { openStore } = await load("store.js");
    const { balances } = await load("settle.js");
    const file = newFile();
    const store = openStore(file);
    const { id } = store.createTrip({ name: "X", people: ["A", "B", "C"] });
    store.addExpense(id, { description: "a", paidBy: "C", cents: 1000, sharedBy: ["A", "B"], weights: { A: 2, B: 1 } });
    assert.deepEqual({ ...balances(openStore(file).getTrip(id)) }, { A: -667, B: -333, C: 1000 });
  }],
  [2, "weights: refused", async () => {
    const { openStore } = await load("store.js");
    const store = openStore(newFile());
    const { id } = store.createTrip({ name: "X", people: ["A", "B", "C"] });
    for (const weights of [{ A: 1 }, { A: 1, B: 0 }, { A: 1, B: 1.5 }, { A: 1, B: 1, C: 1 }])
      assert.throws(() => store.addExpense(id, { description: "a", paidBy: "A", cents: 100, sharedBy: ["A", "B"], weights }), /^Error: Invalid expense/);
  }],
  [2, "remove an expense", async () => {
    const { openStore } = await load("store.js");
    const file = newFile();
    const store = openStore(file);
    const { id } = store.createTrip({ name: "X", people: ["A", "B"] });
    const expense = store.addExpense(id, { description: "a", paidBy: "A", cents: 100 });
    assert.throws(() => store.removeExpense("nothing", expense.id), /^Error: Unknown trip/);
    assert.throws(() => store.removeExpense(id, "nothing"), /^Error: Unknown expense/);
    assert.equal(store.removeExpense(id, expense.id).cents, 100);
    assert.equal(openStore(file).getTrip(id).expenses.length, 0);
  }],
  [2, "API: weights and removal", () => withApp(async (call) => {
    const { id } = (await call("POST", "/api/trips", { name: "Rome", people: ["Ana", "Ben"] })).json;
    const added = await call("POST", `/api/trips/${id}/expenses`, { description: "Hut", paidBy: "Ana", amount: "10", weights: { Ana: 1, Ben: 3 } });
    assert.equal(added.status, 201);
    assert.deepEqual((await call("GET", `/api/trips/${id}/settlement`)).json.balances, { Ana: 750, Ben: -750 });
    assert.equal((await call("DELETE", `/api/trips/${id}/expenses/${added.json.id}`)).status, 204);
    assert.equal((await call("DELETE", `/api/trips/${id}/expenses/${added.json.id}`)).status, 404);
    assert.deepEqual((await call("GET", `/api/trips/${id}/settlement`)).json.payments, []);
  })],
  [2, "API: CSV", () => withApp(async (call) => {
    const { id } = (await call("POST", "/api/trips", { name: "Rome", people: ["Ana", "Ben"] })).json;
    await call("POST", `/api/trips/${id}/expenses`, { description: 'Dinner, "late"', paidBy: "Ana", amount: "1,234.50" });
    await call("POST", `/api/trips/${id}/expenses`, { description: "Taxi", paidBy: "Ben", amount: "5", sharedBy: ["Ana"] });
    const csv = await call("GET", `/api/trips/${id}/expenses.csv`);
    assert.equal(csv.status, 200);
    assert.match(csv.type, /text\/csv/);
    assert.equal(csv.text, 'description,paid_by,amount,shared_by\n"Dinner, ""late""",Ana,1234.50,Ana;Ben\nTaxi,Ben,5.00,Ana');
  })],
];
