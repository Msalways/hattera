// The hidden checks of the team notebook: [from which request, name, check].
import assert from "node:assert/strict";

const textOf = (changes, ...types) => changes.filter(({ type }) => types.includes(type)).map(({ line }) => line).join("\n");
/** Lines both texts keep, at most: the plain table, to compare with. */
function kept(a, b) {
  let row = Array(b.length + 1).fill(0);
  for (const line of a) {
    const next = [0];
    for (let j = 0; j < b.length; j += 1) next.push(line === b[j] ? row[j] + 1 : Math.max(row[j + 1], next[j]));
    row = next;
  }
  return row.at(-1);
}
/** The same numbers on every run. */
function dice(seed) {
  let state = seed;
  return (sides) => {
    state = (state * 48271) % 2147483647;
    return state % sides;
  };
}
const ids = (results) => results.map(({ id }) => id);

export default ({ load, newFile, withApp }) => [
  [1, "csv: read", async () => {
    const { parseCsv } = await load("csv.js");
    assert.deepEqual(parseCsv(""), []);
    assert.deepEqual(parseCsv("a,b\r\n1,\n"), [["a", "b"], ["1", ""]]);
    assert.deepEqual(parseCsv('"a,1","say ""hi""","two\nlines"\nx,y,z'), [["a,1", 'say "hi"', "two\nlines"], ["x", "y", "z"]]);
    assert.throws(() => parseCsv('a,"b'), /^Error: Invalid CSV/);
  }],
  [1, "csv: write", async () => {
    const { formatCsv } = await load("csv.js");
    assert.equal(formatCsv([["a", "b c"], ['x"y', "1,2"], ["two\nlines", ""]]), 'a,b c\n"x""y","1,2"\n"two\nlines",');
  }],
  [1, "pages: versions in the file", async () => {
    const { openPages } = await load("pages.js");
    const file = newFile();
    const pages = openPages(file);
    const page = pages.create({ title: "Plan", text: "one" });
    assert.deepEqual({ title: page.title, text: page.text, version: page.version }, { title: "Plan", text: "one", version: 1 });
    assert.equal(pages.save(page.id, { text: "two", basedOn: 1 }).version, 2);
    assert.equal(pages.save(page.id, { text: "two", basedOn: 2 }).version, 2);
    const again = openPages(file);
    assert.equal(again.get(page.id).text, "two");
    assert.equal(again.get(page.id, 1).text, "one");
    assert.equal(again.get(page.id, 3), null);
    assert.equal(again.get("nothing"), null);
    const history = again.history(page.id);
    assert.deepEqual(history.map(({ version }) => version), [1, 2]);
    assert.ok(history.every(({ at }) => new Date(at).toISOString() === at));
  }],
  [1, "pages: conflict and restore", async () => {
    const { openPages } = await load("pages.js");
    const pages = openPages(newFile());
    const { id } = pages.create({ title: "Plan", text: "one" });
    pages.save(id, { text: "two", basedOn: 1 });
    assert.throws(() => pages.save(id, { text: "other", basedOn: 1 }), /^Error: Conflict/);
    assert.equal(pages.get(id).text, "two");
    const back = pages.restore(id, 1);
    assert.deepEqual([back.text, back.version], ["one", 3]);
    assert.throws(() => pages.restore(id, 9), /^Error: Unknown page/);
    for (const call of [() => pages.save("nothing", { text: "", basedOn: 1 }), () => pages.history("nothing"), () => pages.restore("nothing", 1)]) assert.throws(call, /^Error: Unknown page/);
  }],
  [1, "pages: titles", async () => {
    const { openPages } = await load("pages.js");
    const pages = openPages(newFile());
    for (const title of ["beta", "Alpha", "Gamma"]) pages.create({ title, text: "" });
    assert.deepEqual(pages.list().map(({ title }) => title), ["Alpha", "beta", "Gamma"]);
    for (const page of [{ title: "", text: "" }, { title: "ALPHA", text: "" }, { title: "New", text: 5 }]) assert.throws(() => pages.create(page), /^Error: Invalid page/);
    assert.equal(pages.list().length, 3);
  }],
  [1, "diff: smallest", async () => {
    const { diffLines } = await load("diff.js");
    const roll = dice(7);
    for (let round = 0; round < 60; round += 1) {
      const [a, b] = [0, 0].map(() => Array.from({ length: 1 + roll(12) }, () => "abcd"[roll(4)]));
      const changes = diffLines(a.join("\n"), b.join("\n"));
      assert.equal(textOf(changes, "same", "remove"), a.join("\n"));
      assert.equal(textOf(changes, "same", "add"), b.join("\n"));
      assert.equal(changes.filter(({ type }) => type === "same").length, kept(a, b), `${a} to ${b}`);
    }
  }],
  [1, "diff: removed before added", async () => {
    const { diffLines } = await load("diff.js");
    assert.deepEqual(diffLines("a\nb\nc\nd", "a\nx\ny\nd").map(({ type, line }) => `${type} ${line}`), ["same a", "remove b", "remove c", "add x", "add y", "same d"]);
    assert.deepEqual(diffLines("", "").map(({ type, line }) => [type, line]), [["same", ""]]);
  }],
  [1, "diff: 2,000 lines", async () => {
    const { diffLines } = await load("diff.js");
    const roll = dice(11);
    const [a, b] = [0, 0].map(() => Array.from({ length: 2000 }, () => `line ${roll(300)}`));
    const start = performance.now();
    const changes = diffLines(a.join("\n"), b.join("\n"));
    assert.ok(performance.now() - start < 2000);
    assert.equal(changes.filter(({ type }) => type === "same").length, kept(a, b));
  }],
  [1, "search: words and scores", async () => {
    const { createIndex } = await load("search.js");
    const index = createIndex();
    index.put("a", { title: "Rome trip", text: "The trip to Rome. Rome is old." });
    index.put("b", { title: "Food", text: "Pizza in Rome; café, CAFÉ." });
    index.put("c", { title: "Other", text: "Romeo" });
    assert.deepEqual(index.search("rome").map(({ id, score }) => [id, score]), [["a", 7], ["b", 1]]);
    assert.deepEqual(index.search("Café").map(({ id, score }) => [id, score]), [["b", 2]]);
    assert.deepEqual(index.search("rome trip").map(({ id, score }) => [id, score]), [["a", 13]]);
    index.put("a", { title: "Oslo", text: "" });
    index.remove("b");
    assert.deepEqual(index.search("rome"), []);
  }],
  [1, "search: phrase, start and not", async () => {
    const { createIndex } = await load("search.js");
    const index = createIndex();
    index.put("b", { title: "", text: "red green blue" });
    index.put("a", { title: "", text: "green, red blue" });
    index.put("c", { title: "red", text: "green" });
    assert.deepEqual(ids(index.search('"red green"')), ["b"]);
    assert.deepEqual(ids(index.search("gre*")), ["a", "b", "c"]);
    assert.deepEqual(ids(index.search("green -blue")), ["c"]);
    assert.deepEqual(index.search("-blue"), []);
    assert.deepEqual(index.search("  "), []);
  }],
  [1, "template: values", async () => {
    const { render } = await load("template.js");
    assert.equal(render("Hi {{user.name}}{{missing}}{{user.no.way}}!", { user: { name: "<A&B>" } }), "Hi &lt;A&amp;B&gt;!");
    assert.equal(render("{{{a}}} {{a}} {{n}}", { a: `"'`, n: 0 }), `"' &quot;&#39; 0`);
    assert.equal(render("[{{constructor}}{{a.toString}}]", { a: {} }), "[]");
  }],
  [1, "template: blocks", async () => {
    const { render } = await load("template.js");
    const template = "{{#each rows}}{{@index}}:{{name}}{{#if tags}}({{#each tags}}{{this}}{{sep}}{{/each}}){{else}}-{{/if}} {{else}}none{{/each}}";
    assert.equal(render(template, { sep: ";", rows: [{ name: "a", tags: ["x", "y"] }, { name: "b", tags: [] }] }), "0:a(x;y;) 1:b- ");
    assert.equal(render(template, { rows: [] }), "none");
    assert.equal(render("{{#if a}}yes{{/if}}{{#if b}}no{{/if}}", { a: 1, b: 0 }), "yes");
  }],
  [1, "template: filters", async () => {
    const { render } = await load("template.js");
    assert.equal(render('{{a | trim | upper}} {{b | default "<none>"}} {{c | trim | default "x"}}', { a: " hi ", c: "  " }), "HI &lt;none&gt; x");
  }],
  [1, "template: errors with their line", async () => {
    const { render } = await load("template.js");
    for (const [template, line] of [["a\n{{#if x}}\nb", 2], ["a\nb\n{{/if}}", 3], ["{{#each x}}\n{{#if y}}\n{{/each}}", 3], ["\n{{a | shout}}", 2]])
      assert.throws(() => render(template, {}), (error) => error.message.startsWith(`Template error on line ${line}:`), template);
  }],
  [1, "sheet: arithmetic", async () => {
    const { evaluate } = await load("sheet.js");
    const cells = { A1: "3", A2: "=A1*2", A3: "=a2+1/2", B1: "=-2^2", B2: "=2^3^2", B3: "=10-4-3", C1: "=(1+2)*3", C2: "=1.5&\" x\"", C3: "=2>=2", C4: "note", C5: "=Z9+1", C6: "=1+2&3", C7: "=1<>1" };
    assert.deepEqual({ ...evaluate(cells) }, { A1: 3, A2: 6, A3: 6.5, B1: 4, B2: 64, B3: 3, C1: 9, C2: "1.5 x", C3: true, C4: "note", C5: 1, C6: "33", C7: false });
  }],
  [1, "sheet: functions and ranges", async () => {
    const { evaluate } = await load("sheet.js");
    const values = evaluate({ A1: "1", A2: "text", B1: "5", B3: "6", D1: "=SUM(A1:B3)", D2: "=avg(A1:B3, 4)", D3: "=MIN(A1:B3)+MAX(A1:B3)", D4: "=COUNT(A1:B3)", D5: "=AVG(A2:A2)", D6: "=IF(A1>0, \"yes\", 1/0)", D7: "=SUM(A2:A2)" });
    assert.deepEqual([values.D1, values.D2, values.D3, values.D4, values.D5, values.D6, values.D7], [12, 4, 7, 3, "#DIV/0!", "yes", 0]);
  }],
  [1, "sheet: errors", async () => {
    const { evaluate } = await load("sheet.js");
    const values = evaluate({ A1: "=1/0", A2: "=A1+1", A3: "=\"x\"*2", A4: "=NOPE(1)", A5: "=1+", B1: "=B2", B2: "=B3+1", B3: "=B1", B4: "=B1+1", C1: "=C1" });
    assert.deepEqual({ ...values }, { A1: "#DIV/0!", A2: "#DIV/0!", A3: "#VALUE!", A4: "#NAME?", A5: "#ERROR!", B1: "#CYCLE!", B2: "#CYCLE!", B3: "#CYCLE!", B4: "#CYCLE!", C1: "#CYCLE!" });
  }],
  [1, "sheet: a chain of 1,000", async () => {
    const { evaluate } = await load("sheet.js");
    const cells = { A1: "1" };
    for (let row = 1000; row > 1; row -= 1) cells[`A${row}`] = `=A${row - 1}+1`;
    assert.equal(evaluate(cells).A1000, 1000);
  }],
  [1, "events: days and weeks", async () => {
    const { occurrences } = await load("repeat.js");
    assert.deepEqual(occurrences({ start: "2026-02-26", every: "day", interval: 2 }, "2026-02-27", "2026-03-04"), ["2026-02-28", "2026-03-02", "2026-03-04"]);
    // 2026-01-07 is a Wednesday: the Monday of that week is before the start.
    assert.deepEqual(occurrences({ start: "2026-01-07", every: "week", interval: 2, weekdays: ["FR", "MO"] }, "2026-01-01", "2026-02-10"), ["2026-01-09", "2026-01-19", "2026-01-23", "2026-02-02", "2026-02-06"]);
    assert.deepEqual(occurrences({ start: "2026-01-07", every: "week" }, "2026-01-08", "2026-01-21"), ["2026-01-14", "2026-01-21"]);
  }],
  [1, "events: months and years", async () => {
    const { occurrences } = await load("repeat.js");
    assert.deepEqual(occurrences({ start: "2026-01-31", every: "month" }, "2026-01-01", "2026-06-30"), ["2026-01-31", "2026-03-31", "2026-05-31"]);
    assert.deepEqual(occurrences({ start: "2024-02-29", every: "year" }, "2024-01-01", "2033-01-01"), ["2024-02-29", "2028-02-29", "2032-02-29"]);
  }],
  [1, "events: count, until and except", async () => {
    const { occurrences } = await load("repeat.js");
    assert.deepEqual(occurrences({ start: "2026-01-01", every: "day", count: 5, except: ["2026-01-04"] }, "2026-01-03", "2026-12-31"), ["2026-01-03", "2026-01-05"]);
    assert.deepEqual(occurrences({ start: "2026-01-31", every: "month", count: 2 }, "2026-01-01", "2026-12-31"), ["2026-01-31", "2026-03-31"]);
    assert.deepEqual(occurrences({ start: "2026-01-01", every: "week", until: "2026-01-15" }, "2026-01-01", "2026-12-31"), ["2026-01-01", "2026-01-08", "2026-01-15"]);
  }],
  [1, "events: refused, and an old one", async () => {
    const { occurrences } = await load("repeat.js");
    for (const event of [{ start: "2026-02-30", every: "day" }, { start: "2026-01-01", every: "hour" }, { start: "2026-01-01", every: "day", interval: 0 }, { start: "2026-01-01", every: "week", weekdays: ["XX"] }, { start: "2026-01-01", every: "day", count: 1.5 }])
      assert.throws(() => occurrences(event, "2026-01-01", "2026-01-31"), /^Error: Invalid event/, JSON.stringify(event));
    const start = performance.now();
    assert.deepEqual(occurrences({ start: "1926-01-01", every: "day" }, "2026-01-01", "2026-01-02"), ["2026-01-01", "2026-01-02"]);
    assert.ok(performance.now() - start < 1000);
  }],
  [1, "API: pages", () => withApp(async (call) => {
    assert.deepEqual((await call("GET", "/api/pages")).json, []);
    const made = await call("POST", "/api/pages", { title: "Plan", text: "a\nb" });
    assert.equal(made.status, 201);
    const path = `/api/pages/${made.json.id}`;
    const saved = await call("PUT", path, { text: "a\nc", basedOn: 1 });
    assert.deepEqual([saved.status, saved.json.version], [200, 2]);
    assert.equal((await call("GET", path)).json.text, "a\nc");
    assert.equal((await call("GET", `${path}?version=1`)).json.text, "a\nb");
    assert.deepEqual((await call("GET", `${path}/diff?from=1&to=2`)).json, { changes: [{ type: "same", line: "a" }, { type: "remove", line: "b" }, { type: "add", line: "c" }] });
    const conflict = await call("PUT", path, { text: "a\nd", basedOn: 1 });
    assert.equal(conflict.status, 409);
    assert.equal(typeof conflict.json.error, "string");
  })],
  [1, "API: search, also after a new start", async () => {
    const file = newFile();
    let id;
    await withApp(async (call) => {
      ({ id } = (await call("POST", "/api/pages", { title: "Plan", text: "old words" })).json);
      await call("PUT", `/api/pages/${id}`, { text: "new words", basedOn: 1 });
      assert.deepEqual((await call("GET", "/api/search?q=old")).json, []);
    }, file);
    await withApp(async (call) => assert.deepEqual((await call("GET", "/api/search?q=%22new%20words%22")).json, [{ id, title: "Plan", score: 1 }]), file);
  }],
  [1, "API: render, sheet and events", () => withApp(async (call) => {
    assert.deepEqual((await call("POST", "/api/render", { template: "Hi {{name}}", data: { name: "Ana" } })).json, { text: "Hi Ana" });
    assert.deepEqual((await call("POST", "/api/sheet", { csv: "2,,=A1*3\n\"=SUM(A1,C1)\"" })).json, { cells: { A1: 2, C1: 6, A2: 8 } });
    assert.deepEqual((await call("POST", "/api/occurrences", { event: { start: "2026-01-01", every: "day" }, from: "2026-01-02", to: "2026-01-03" })).json, { dates: ["2026-01-02", "2026-01-03"] });
  })],
  [1, "API: errors", () => withApp(async (call) => {
    const { id } = (await call("POST", "/api/pages", { title: "Plan", text: "" })).json;
    for (const [method, path, body, status] of [
      ["POST", "/api/pages", "{broken", 400], ["POST", "/api/pages", { title: "", text: "" }, 400], ["POST", "/api/render", { template: "{{#if a}}", data: {} }, 400],
      ["POST", "/api/occurrences", { event: { start: "no", every: "day" }, from: "2026-01-01", to: "2026-01-02" }, 400], ["POST", "/api/sheet", { csv: '"open' }, 400],
      ["GET", "/api/pages/nothing", undefined, 404], ["GET", `/api/pages/${id}?version=7`, undefined, 404], ["PUT", "/api/pages/nothing", { text: "", basedOn: 1 }, 404], ["GET", "/api/other", undefined, 404],
    ]) {
      const answer = await call(method, path, body);
      assert.equal(answer.status, status, `${method} ${path}`);
      assert.equal(typeof answer.json?.error, "string", `${method} ${path}`);
    }
  })],
  [1, "page: lists pages, escaped, with a form", () => withApp(async (call) => {
    await call("POST", "/api/pages", { title: "<b>Plan</b>", text: "" });
    const page = await call("GET", "/");
    assert.equal(page.status, 200);
    assert.match(page.type, /text\/html/);
    assert.match(page.text, /<form/i);
    assert.doesNotMatch(page.text, /<b>Plan<\/b>/);
  })],
  [2, "merge: one side, and both the same", async () => {
    const { merge3 } = await load("diff.js");
    const base = "a\nb\nc\nd\ne\nf\ng";
    assert.deepEqual({ ...merge3(base, "a\nB\nc\nd\ne\nf\ng", "a\nb\nc\nd\ne\nF\ng\nh") }, { text: "a\nB\nc\nd\ne\nF\ng\nh", conflicts: 0 });
    assert.deepEqual({ ...merge3(base, "a\nc\nd\ne\nX\ng", "a\nb\nc\nd\ne\nX\ng") }, { text: "a\nc\nd\ne\nX\ng", conflicts: 0 });
    assert.deepEqual({ ...merge3(base, base, base) }, { text: base, conflicts: 0 });
  }],
  [2, "merge: conflicts", async () => {
    const { merge3 } = await load("diff.js");
    const merged = merge3("a\nb\nc\nd\ne\nf\ng", "a\nM\nc\nd\ne\nf\nm", "a\nT\nc\nd\ne\nf\nt");
    assert.deepEqual({ ...merged }, { text: "a\n<<<<<<< mine\nM\n=======\nT\n>>>>>>> theirs\nc\nd\ne\nf\n<<<<<<< mine\nm\n=======\nt\n>>>>>>> theirs", conflicts: 2 });
  }],
  [2, "API: merge when saving", () => withApp(async (call) => {
    const { id } = (await call("POST", "/api/pages", { title: "Plan", text: "a\nb\nc\nd\ne" })).json;
    await call("PUT", `/api/pages/${id}`, { text: "A\nb\nc\nd\ne", basedOn: 1 });
    const merged = await call("PUT", `/api/pages/${id}`, { text: "a\nb\nc\nd\nE", basedOn: 1 });
    assert.deepEqual([merged.status, merged.json.text, merged.json.version], [200, "A\nb\nc\nd\nE", 3]);
    const refused = await call("PUT", `/api/pages/${id}`, { text: "Z\nb\nc\nd\ne", basedOn: 1 });
    assert.equal(refused.status, 409);
    assert.equal(typeof refused.json.error, "string");
    assert.match(refused.json.merged, /^<<<<<<< mine\nZ\n=======\nA\n>>>>>>> theirs\n/);
    assert.equal((await call("GET", `/api/pages/${id}`)).json.version, 3);
  })],
  [2, "pages: save still refuses", async () => {
    const { openPages } = await load("pages.js");
    const pages = openPages(newFile());
    const { id } = pages.create({ title: "Plan", text: "a\nb\nc" });
    pages.save(id, { text: "A\nb\nc", basedOn: 1 });
    assert.throws(() => pages.save(id, { text: "a\nb\nC", basedOn: 1 }), /^Error: Conflict/);
  }],
  [2, "sheet: ROUND", async () => {
    const { evaluate } = await load("sheet.js");
    assert.deepEqual({ ...evaluate({ A1: "=ROUND(2.5, 0)", A2: "=ROUND(-2.5, 0)", A3: "=ROUND(1.234, 2)", A4: "=ROUND(1250, -2)" }) }, { A1: 3, A2: -3, A3: 1.23, A4: 1300 });
  }],
  [2, "sheet: insert a row", async () => {
    const { evaluate, insertRow } = await load("sheet.js");
    const cells = { A1: "1", A2: "2", A3: "=SUM(A1:A2) + A2", B1: "=A3 & \" A3\"", B3: "A2" };
    const moved = insertRow(cells, 2);
    assert.deepEqual({ ...moved }, { A1: "1", A3: "2", A4: "=SUM(A1:A3) + A3", B1: "=A4 & \" A3\"", B4: "A2" });
    assert.equal(evaluate(moved).A4, 5);
    assert.equal(cells.A2, "2");
  }],
  [2, "events: a weekday of the month", async () => {
    const { occurrences } = await load("repeat.js");
    const monthly = (on, extra = {}) => ({ start: "2026-01-10", every: "month", on, ...extra });
    assert.deepEqual(occurrences(monthly({ weekday: "FR", nth: 2 }), "2026-01-01", "2026-04-30"), ["2026-02-13", "2026-03-13", "2026-04-10"]);
    assert.deepEqual(occurrences(monthly({ weekday: "FR", nth: -1 }), "2026-01-01", "2026-03-31"), ["2026-01-30", "2026-02-27", "2026-03-27"]);
    assert.deepEqual(occurrences(monthly({ weekday: "FR", nth: 5 }, { count: 2 }), "2026-01-01", "2026-12-31"), ["2026-01-30", "2026-05-29"]);
    for (const event of [monthly({ weekday: "FR", nth: 0 }), monthly({ weekday: "XX", nth: 1 }), { ...monthly({ weekday: "FR", nth: 1 }), every: "week" }]) assert.throws(() => occurrences(event, "2026-01-01", "2026-02-01"), /^Error: Invalid event/);
  }],
  [2, "search: title and limit", async () => {
    const { createIndex } = await load("search.js");
    const index = createIndex();
    index.put("a", { title: "Rome", text: "rome" });
    index.put("b", { title: "Food", text: "rome rome rome" });
    index.put("c", { title: "Rome food", text: "" });
    assert.deepEqual(index.search("title:rome").map(({ id, score }) => [id, score]), [["a", 5], ["c", 5]]);
    assert.deepEqual(ids(index.search("rome", { limit: 2 })), ["a", "c"]);
  }],
  [2, "csv: other separators", async () => {
    const { parseCsv, formatCsv } = await load("csv.js");
    assert.deepEqual(parseCsv('a;"b;c";d,e', { separator: ";" }), [["a", "b;c", "d,e"]]);
    assert.equal(formatCsv([["a;b", "c,d"]], { separator: ";" }), '"a;b";c,d');
    assert.deepEqual(parseCsv("a\tb", { separator: "\t" }), [["a", "b"]]);
  }],
  [2, "API: limit and separator", () => withApp(async (call) => {
    for (const title of ["One", "Two", "Three"]) await call("POST", "/api/pages", { title, text: "word" });
    assert.equal((await call("GET", "/api/search?q=word&limit=2")).json.length, 2);
    assert.deepEqual((await call("POST", "/api/sheet", { csv: "1;=A1+1", separator: ";" })).json, { cells: { A1: 1, B1: 2 } });
  })],
];
