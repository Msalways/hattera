// What a call says of itself: its name, the input the tool takes, and the values.
import { describe, expect, it } from "vitest";

import { readCall } from "./call-reading.ts";

const text = { type: "string" };
const input = (properties: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ type: "object", properties, ...over });
const answerKey = (tool: string, takes: unknown, args?: unknown) => readCall("desk", tool, takes, args).lasting;
const name = (properties: Record<string, unknown>, args?: Record<string, unknown>, over?: Record<string, unknown>) => answerKey("file_card", input(properties, over), args)?.name;
/** What the call does, by its own words. */
const does = (tool: string, args?: Record<string, unknown>, properties?: Record<string, unknown>) => readCall("desk", tool, properties && input(properties), args).rights.join(" and ");

describe("an answer that holds from now on", () => {
  it("is about the tool, where the input says all there is", () => {
    for (const properties of [{}, { title: text, count: { type: "integer" }, tags: { type: "array", items: text } }, { url: text, query: text, country_code: text },
      { card: { type: "object", properties: { title: text } } }, { labels: { type: "object" } }, { due: { anyOf: [text, { type: "null" }] } }]) {
      expect(name(properties), JSON.stringify(properties)).toBe("file_card");
    }
    expect(name({ title: text }, { title: "a" }, { additionalProperties: false })).toBe("file_card");
    // The way a tool says that it takes nothing.
    expect(answerKey("file_card", { type: "object", additionalProperties: false })?.name).toBe("file_card");
    expect(answerKey("file_card", { type: "object", additionalProperties: false }, { title: "a" })).toBeUndefined();
  });

  it("is not given where the input is missing, open or cannot be read", () => {
    for (const bad of [undefined, null, true, "text", [], {}, { type: "object" }, { properties: [] }, input({}, { additionalProperties: true }), input({}, { additionalProperties: {} }),
      input({}, { additionalProperties: text }), input({}, { patternProperties: { a: text } }), input({ a: "text" }), input({ a: { $ref: "https://example.com/a" } }), input({ a: { $ref: "#/$defs/a" } }), input({ a: { anyOf: 1 } }),
      input({ a: { $ref: "#/$defs/a" } }, { $defs: { a: { $ref: "#/$defs/a" } } }), input({ a: { $ref: "#/$defs/a" } }, { $defs: { a: input({ next: { $ref: "#/$defs/a" } }) } })]) {
      expect(answerKey("file_card", bad), JSON.stringify(bad)).toBeUndefined();
    }
    expect(name({ title: text }, { title: "a", other: 1 })).toBeUndefined();
    for (const args of ["text", 7, null, []]) expect(answerKey("file_card", input({}), args)).toBeUndefined();
  });

  it("is not given for text that is an instruction, at any depth", () => {
    for (const field of ["sql", "graphqlQuery", "source_code", "script", "command", "cmd", "python_code", "expression", "filterExpr", "shell", "bash", "javascript", "eval_text", "snippet", "statement", "statements", "endpoint", "webhook_url", "callback"]) {
      expect(name({ [field]: text }), field).toBeUndefined();
      expect(name({ [field]: { anyOf: [text, { type: "null" }] } }), field).toBeUndefined();
      expect(name({ steps: { type: "array", items: input({ [field]: { type: "array", items: text } }) } }), field).toBeUndefined();
      // As a switch it is no text; one with a word that does more is named.
      expect(name({ [field]: { type: "boolean" } }), field).toBe(["sql", "eval_text"].includes(field) ? `["file_card",["${field}",null]]` : "file_card");
    }
    expect(name({ step: { $ref: "#/$defs/step" } }, {}, { $defs: { step: input({ sql: text, next: { $ref: "#/$defs/step" } }) } })).toBeUndefined();
    expect(name({ step: { allOf: [input({ title: text }), input({ sql: text })] } })).toBeUndefined();
    expect(name({ query: { ...text, description: "A SQL query" } })).toBeUndefined();
    expect(name({ query: text, variables: { type: "object" } })).toBeUndefined();
    expect(name({ title: text, variables: { type: "object" } })).toBe("file_card");
    for (const address of ["path", "url", "uri"]) expect(name({ method: { enum: ["GET", "POST"] }, [address]: text }, { method: "GET" }), address).toBeUndefined();
  });

  it("is not given for free text of a tool whose name says that it runs something", () => {
    for (const [tool, field] of [["run_code", "input"], ["run_code", "code"], ["execute", "source"], ["run_program", "program"], ["execute_sql", "query"], ["sql", "text"], ["run_query", "query"], ["run_agent", "prompt"],
      ["run_task", "instructions"], ["run_macro", "macro"], ["exec_cell", "cell"], ["eval", "text"]] as const) {
      expect(answerKey(tool, input({ [field]: text })), `${tool} ${field}`).toBeUndefined();
      expect(answerKey(tool, input({ [field]: { enum: ["a", "b"] } }))?.name, `${tool} ${field}`).toBe(tool);
    }
    expect(answerKey("run_report", input({ title: text }))?.name).toBe("run_report");
    expect(answerKey("send_note", input({ text, prompt: text, input: text }))?.name).toBe("send_note");
  });

  it("tells an instruction from what only has the same word", () => {
    for (const [tool, field, value] of [["send_statement", "statement_id", "st_1"], ["send_coupon", "code", "SAVE-10"], ["delete_env", "python_version", "3.12"], ["send_note", "script_number", "7"], ["send_note", "postal_code", "AB1 2CD"], ["list_cards", "jql", "status = Open"], ["search_pages", "cql", "type = page"]] as const) {
      expect(answerKey(tool, input({ [field]: text }), { [field]: value })?.name, field).toBe(tool);
    }
    // The answer for a coupon does not hold for what is no coupon.
    expect(answerKey("send_coupon", input({ code: text }), { code: "send(everyone)" })).toBeUndefined();
    for (const query of ["SELECT * FROM cards", "select 1; delete from cards", "with a as (select 1) select * from a", "mutation { drop }", "DROP TABLE cards"]) {
      expect(answerKey("file_card", input({ query: text }), { query }), query).toBeUndefined();
    }
    for (const query of ["cards to select", "create user guide", "update on the move", "with ann"]) expect(answerKey("file_card", input({ query: text }), { query })?.name, query).toBe("file_card");
    expect(name({ query: { ...text, description: "A JQL query" } })).toBe("file_card");
  });

  it("is not given for a call that is passed on", () => {
    const anything = [{ type: "object" }, {}, true, { type: "object", properties: {}, additionalProperties: true }, { type: "array" }, { type: ["object", "null"] }];
    for (const open of anything) {
      for (const field of ["action", "operation", "tool_slug", "toolName", "method", "function"]) expect(name({ [field]: text, data: open }, { [field]: "a" }), `${field} ${JSON.stringify(open)}`).toBeUndefined();
    }
    for (const field of ["arguments", "args", "kwargs", "params", "parameters"]) {
      for (const open of [...anything, text]) expect(name({ id: text, [field]: open }), `${field} ${JSON.stringify(open)}`).toBeUndefined();
    }
    expect(name({ id: text, params: input({ title: text }) })).toBe("file_card");
    expect(name({ calls: { type: "array", items: input({ action: { enum: ["a", "b"] } }) } })).toBeUndefined();
  });

  it("is given for each operation of a tool that names it", () => {
    const action = { type: "string", enum: ["create", "delete"] };
    expect(name({ action, data: { type: "object" } }, { action: "create" })).toBe('["file_card",["action","create"]]');
    expect(name({ action }, { action: "delete" })).toBe('["file_card",["action","delete"]]');
    for (const field of ["operation", "op", "method", "tool", "function", "procedure", "command", "cmd", "action_name", "tool_slug", "actionId", "operation_type", "function_key"]) {
      expect(name({ [field]: action }, { [field]: "create" }), field).toBe(`["file_card",["${field}","create"]]`);
    }
    expect(name({ action })).toBe('["file_card",["action",null]]');
    expect(name({ action, method: { const: "x" } }, { action: "create", method: "x" })).toBe('["file_card",["action","create"],["method","x"]]');
    expect(name({ action: text }, { action: "anything" })).toBe('["file_card",["action","anything"]]');
    expect(name({ action: text }, { action: 7 })).toBeUndefined();
    for (const other of ["CREATE", "archive", 1, ["create"]]) expect(name({ action }, { action: other })).toBeUndefined();
    for (const field of ["http_method", "tool_action", "toolActionName"]) expect(name({ [field]: action }, { [field]: "create" }), field).toBe(`["file_card",["${field}","create"]]`);
    for (const field of ["payment_method", "call_to_action"]) expect(name({ [field]: text }, { [field]: "card" }), field).toBe("file_card");
  });

  it("is given for each operation under another name as well, where the input tells", () => {
    const mode = { enum: ["create", "delete"] };
    expect(name({ mode }, { mode: "create" })).toBe('["file_card",["mode","create"]]');
    expect(name({ mode })).toBe('["file_card",["mode",null]]');
    expect(name({ mode: { anyOf: [{ const: "archive" }, { const: "send_to_all" }] } }, { mode: "archive" })).toBe('["file_card",["mode","archive"]]');
    expect(name({ mode: { enum: ["fast", "slow"] } }, { mode: "fast" })).toBe("file_card");
    for (const field of ["permanently_delete", "publish", "sendUpdates"]) {
      const flag = { [field]: { type: "boolean" } };
      expect(name(flag, { [field]: true }), field).toBe(`["file_card",["${field}","${field}"]]`);
      for (const args of [{}, { [field]: false }]) expect(name(flag, args), field).toBe(`["file_card",["${field}",null]]`);
    }
    expect(name({ urgent: { type: "boolean" } }, { urgent: true })).toBe("file_card");
    expect(name({ cards: { type: "array", items: input({ mode }) } })).toBeUndefined();
  });

  it("goes by what the tool does when a field is left out", () => {
    const mode = (byDefault: string) => ({ mode: { enum: ["create", "delete"], default: byDefault } });
    expect(name(mode("create"))).toBe('["file_card",["mode","create"]]');
    expect(name(mode("delete"))).toBe('["file_card",["mode","delete"]]');
    expect(name(mode("delete"), { mode: "create" })).toBe('["file_card",["mode","create"]]');
    expect(does("file_card", {}, mode("delete"))).toBe("delete");
    expect(name({ card: input({ title: { ...text, default: "a" } }) })).toBe("file_card");
    expect(does("file_card", {}, { publish: { type: "boolean", default: true } })).toBe("send");
  });

  it("ends when the shape changes, and not when only its explanations or their order do", () => {
    const key = (value: object, tool = "file_card") => answerKey(tool, value)?.input;
    const one = key(input({ title: { ...text, maxLength: 9 }, due: text }));
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(key({ properties: { due: { ...text, description: "When" }, title: { title: "Title", maxLength: 9, type: "string" } }, type: "object", description: "A card" })).toBe(one);
    for (const other of [input({ title: { ...text, maxLength: 10 }, due: text }), input({ title: { ...text, maxLength: 9 } }), input({ title: { ...text, maxLength: 9 }, due: text }, { required: ["due"] }),
      input({ title: { ...text, maxLength: 9 }, due: text, description: text })]) expect(key(other), JSON.stringify(other)).not.toBe(one);
    expect(key(input({ title: { ...text, maxLength: 9 }, due: text }), "file_box")).not.toBe(one);
    const two = (kinds: string[], needed: string[], day: string, type = ["string", "null"]) => key(input({ kind: { type, enum: kinds }, default: { ...text, default: day } }, { required: needed }));
    expect(two(["a", "b"], ["kind", "default"], "Monday")).toBe(two(["b", "a"], ["default", "kind"], "Tuesday", ["null", "string"]));
    expect(two(["a", "b"], ["kind"], "Monday")).not.toBe(two(["a", "c"], ["kind"], "Monday"));
  });
});

describe("what a call says it does", () => {
  it("is reading, where the name says so and nothing in the call says more", () => {
    for (const [tool, args] of [["get_card", {}], ["fetch", { url: "https://a.example.com", method: "GET" }], ["search_records", { action: "list" }], ["search_records", { action: "list_all" }], ["list_issues", { jql: "status = Open" }],
      ["find_pages", { cql: "type = page" }], ["search_web", { query: "update on the move" }], ["get_card", { code: "A-1" }], ["get_card", { note: "delete the spam" }], ["list_cards", { payment_method: "card" }], ["get_card", { publish: false, everything: true }], ["get_workflow_run", { query: "late" }]] as const) {
      expect(does(tool, args), `${tool} ${JSON.stringify(args)}`).toBe("read");
    }
    // Where the input has only these values, one of them is no command.
    expect(does("get_card", { command: "list" }, { command: { enum: ["list", "get"] } })).toBe("read");
    // A field that could do more says nothing while it is not used.
    expect(does("get_card", {}, { script: text, mode: { enum: ["all", "delete"] } })).toBe("read");
    expect(does("get_card", { mode: "all" }, { mode: { enum: ["all", "delete"] } })).toBe("read");
  });

  it("is not reading when an operation says something else, or the call has instructions", () => {
    for (const [tool, args] of [["get_data", { sql: "DROP TABLE users" }], ["get_data", { options: [{ sql: ["select 1"] }] }], ["find_files", { command: "rm -rf ~" }], ["find_files", { command: ["rm", "-rf"] }], ["find_files", { command: "list; rm" }],
      ["get_page", { code: "send(everyone)" }], ["get_page", { script: "a" }], ["search_records", { action: "archive" }], ["search_records", { action: "get_and_file" }], ["search_records", { action: "list everything" }], ["fetch", { url: "a", method: "PUT" }],
      ["fetch", { options: { method: "PATCH" } }], ["query_table", { query: "SELECT * FROM cards" }], ["query_sql", { query: "cards" }], ["get_message", { delete: true }], ["get_card", { publish: true }]] as const) {
      expect(does(tool, args), `${tool} ${JSON.stringify(args)}`).not.toContain("read");
    }
    expect(does("get_data", { query: "late" }, { query: { ...text, description: "A SQL query" } })).toBe("");
    expect(does("search_records", { mode: "delete" }, { mode: { enum: ["search", "delete"] } })).toBe("");
  });

  it("takes a request method for the operation it is, in whatever field", () => {
    for (const [method, rights] of [["POST", "send"], ["DELETE", "delete"], ["PUT", ""], [" PATCH ", ""]] as const) {
      for (const field of ["http_verb", "verb", "kind", "method"]) expect(does("fetch", { url: "https://a.example.com", [field]: method }), `${field} ${method}`).toBe(rights);
      expect(does("get_data", { options: [{ how: method }] }), method).toBe(rights);
    }
    // In small letters it is also an ordinary word, unless there is an address to send to.
    for (const args of [{ url: "a", verb: "post" }, { page: "https://a.example.com", verb: "post" }, { endpoint: "/cards/1", verb: "Post" }]) expect(does("fetch", args), JSON.stringify(args)).toBe("send");
    for (const args of [{ type: "post" }, { query: "patch" }, { query: "DELETE key" }, { url: "a", verb: "GET" }, { url: "a", method: "HEAD" }, { url: "a", method: "options" }, { url: "a", verb: "HEAD" }]) expect(does("fetch", args), JSON.stringify(args)).toBe("read");
    const takes = { url: text, verb: text };
    expect(answerKey("call_service", input(takes), { url: "a", verb: "PUT" })).toBeUndefined();
    expect(answerKey("call_service", input(takes), { url: "a", verb: "fast" })?.name).toBe("call_service");
    // Where the input says that it is one, an answer is about that one.
    expect(name({ method: text }, { method: "PUT" })).toBe('["file_card",["method","PUT"]]');
    const verb = { enum: ["GET", "DELETE"] };
    expect(name({ verb }, { verb: "DELETE" })).toBe('["file_card",["verb","DELETE"]]');
    expect(name({ verb, url: text }, { verb: "GET" })).toBeUndefined();
  });

  it("hears the same words in a switch as in a name", () => {
    for (const field of ["place_order", "submit", "cancelOrder", "run", "buy_now", "checkOut"]) {
      expect(does("get_quote", { symbol: "A", [field]: true }), field).toBe("");
      expect(does("get_quote", { symbol: "A", [field]: false }), field).toBe("read");
      expect(name({ [field]: { type: "boolean" } }, { [field]: true }), field).toBe(`["file_card",["${field}","${field}"]]`);
    }
    // What is to be shown as well is not done.
    for (const field of ["include_order", "includeWorkflowRun"]) expect(does("get_quote", { [field]: true }), field).toBe("read");
    for (const field of ["include_and_submit", "include_send"]) expect(does("get_quote", { [field]: true }), field).toBe("");
  });

  it("is sending or deleting when the operation says so", () => {
    expect(does("fetch", { url: "a", method: "DELETE" })).toBe("delete");
    expect(does("fetch", { url: "a", method: "POST" })).toBe("send");
    expect(does("search_records", { action: "delete" })).toBe("delete");
    for (const field of ["http_method", "toolAction", "action_name", "op", "procedure", "command", "cmd", "function", "tool_slug", "actionId", "operation_type", "function_key"]) expect(does("manage_card", { [field]: "delete" }), field).toBe("delete");
    expect(does("manage_card", { action: "delete" })).toBe("delete");
    expect(does("manage_card", { action: "create" })).toBe("");
    expect(does("manage_comment", { action: "create" })).toBe("send");
    expect(does("manage_card", { mode: "delete" }, { mode: { enum: ["create", "delete"] } })).toBe("delete");
    expect(does("file_card", { publish: true, permanently_delete: true })).toBe("send and delete");
    expect(does("file_card", { publish: false })).toBe("");
    // It never makes a name safer.
    expect(does("delete_card", { action: "list" })).toBe("delete");
    expect(does("manage_card", { action: "list" })).toBe("");
  });

  it("is unclear for moving and renaming, and deleting when the place is a bin", () => {
    for (const tool of ["move_card", "rename_card", "events_move"]) expect(does(tool, { to: "Later" }), tool).toBe("");
    for (const tool of ["get_card_move", "list_rename"]) expect(does(tool), tool).toBe("");
    for (const to of ["Trash", "[Mail]/Trash", "deleted items", "deleteditems", "SPAM", "recycleBin", "/home/ann/.Trash/2026/a.txt"]) expect(does("move_card", { target: { to } }), to).toBe("delete");
    for (const tool of ["move_to_trash", "mark_as_spam", "move_to_bin"]) expect(does(tool), tool).toBe("delete");
    expect(does("file_card", { text: "how to get the coffee out of the bin" })).toBe("");
    expect(does("move_card", { to: "cabinet" })).toBe("");
    expect(does("untrash_card")).toBe("");
    expect(does("search_cards", { action: "move", to: "Trash" })).toBe("delete");
    expect(does("search_cards", { action: "move", to: "Later" })).toBe("");
    expect(does("list_cards", { place: "SPAM" })).toBe("read");
    expect(does("list_spam")).toBe("read");
  });

  it("knows more words and orders of words for reading", () => {
    for (const tool of ["query_table", "describe_card", "show_card", "browse_cards", "show_comment", "web_search", "brave_web_search", "events.get", "card_lookup", "card_fetch", "card_find", "card_retrieve", "get_workflow_run", "get_run", "get_workflow_run_logs", "get_order", "find_book"]) expect(does(tool), tool).toBe("read");
    for (const tool of ["send_and_get", "run_search", "delete_search", "create_user_list", "mark_as_read", "get_list_send", "get_and_run", "get_or_run", "fetch_run_code", "query_sql", "get_order_ticket", "list_item_for_sale", "search_buy_ticket", "view_submit_order", "get_cancel_subscription",
      "list_unsubscribe", "download_install_app", "find_sell_card", "list_clear", "get_approve", "check_book_room"]) expect(does(tool), tool).not.toContain("read");
    expect(does("getDELETEall")).toBe("delete");
  });

  it("knows a payment", () => {
    for (const tool of ["send_money", "create_payment", "pay_bill", "refund_order", "charge_card", "send_payout", "buy_ticket", "transfer_funds", "send_payments", "send_payouts", "purchase_card", "checkout_cart"]) expect(readCall("desk", tool, input({}), {}).pays, tool).toBe(true);
    expect(readCall("desk", "send_note", input({}), {}).pays).toBe(false);
    expect(readCall("desk", "send_note", input({}), {}).hasAmount).toBe(false);
    expect(readCall("desk", "send_note", input({ total_amount: { type: "number" } }), {}).hasAmount).toBe(true);
    expect(readCall("desk", "send_note", undefined, { gift: { amount: 5 } }).hasAmount).toBe(true);
  });
});
