// The way in is held: a failure while a request, upgrade, connection or packet
// is being handled gives that client its answer, and no listener takes a
// request's target on trust.
//
//   node scripts/check-request-listeners.mjs
//
// Node ignores what a listener returns, so a throw or a rejection in one
// stops the server for everyone. In the shipped code under ROOTS this fails on
//   - a server or datagram socket made with a handler that is not wrapped,
//   - a listener of an event a client can cause that is not wrapped (EVENTS),
//   - a WebSocketServer that opens a listener of its own, and
//   - an address parsed on a base, `new URL(x, base)`, in a file that listens
//     or is handed requests, unless x is written out there. That is how a
//     request's target is read, whatever the variable holding it is called;
//     readRequestTarget (shared/request-target.mjs) is the one that cannot
//     throw. `new URL(req.url)` with no base fails in any file.
// The wrappers are in shared/request-listener.mjs. A handler is passed as the
// wrapper's call itself, or as a constant of the same file that holds one, so
// a reader of the listener sees that it is held.
//
// Servers are recognised through aliases, destructuring, `require` and
// `import()`; events through `on("x")`, `["on"]("x")` and a constant. It reads
// one file at a time, so it cannot see an event name computed at run time, or
// what a function in another file does with a target it is given.
//
// It checks the way in and nothing after it. A callback that runs once the
// handler returned (a timer, a "data" or "end" event, a promise nobody waits
// for) is not checked: shared/last-resort.mjs logs an error there and restarts
// the server. holdCallback is for the ones a client waits for, or can cause.
//
// EXCEPTIONS names each known site with a reason and the text of its line, so
// another one in the same file is not let through in its place. One that is
// no longer there fails too.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ROOTS = ["server", "companion", "electron", "enterprise", "shared"];

/** { file, rule, line, why }: `line` is the source line, trimmed. */
export const EXCEPTIONS = [
  {
    file: "electron/vendor/electron-updater.cjs",
    rule: "request listener",
    line: 'this.server.on("request", (request, response) => {',
    why: "Generated from the electron-updater package by scripts/bundle-updater.mjs, so an edit is lost. It listens on loopback only while macOS takes over a downloaded update, and compares the target as text without parsing it.",
  },
  // The bundle is one file, so its download code counts as part of a file that listens.
  {
    file: "electron/vendor/electron-updater.cjs",
    rule: "target parse",
    line: "return new url_1.URL(url, baseUrl);",
    why: "The updater's own address for a release it downloads, in the same generated bundle; never a target it received.",
  },
  {
    file: "electron/vendor/electron-updater.cjs",
    rule: "target parse",
    line: "const result = new url_1.URL(pathname, baseUrl);",
    why: "The updater's own address for a release it downloads, in the same generated bundle; never a target it received.",
  },
  {
    file: "electron/vendor/electron-updater.cjs",
    rule: "target parse",
    line: "const url = options.host == null || options.host === \"github.com\" ? (0, util_1.newUrlFromBase)(`${this.basePath}/latest`, this.baseUrl) : new url_1.URL(`${this.computeGithubBasePath(`/repos/${options.owner}/${options.repo}/releases`)}/latest`, this.baseApiUrl);",
    why: "The updater's own address for a release it downloads, in the same generated bundle; never a target it received.",
  },
  {
    file: "server/mcp-http.ts",
    rule: "target parse",
    line: "return URL.canParse(named, base) ? new URL(named, base) : undefined;",
    why: "The endpoint an MCP server names for itself, or where it sends a request on to; one that cannot be read is refused. Its Request parameter is fetch's, not one received.",
  },
  {
    file: "enterprise/server/workspace-access.ts",
    rule: "target parse",
    line: "const response = await fetchImpl(new URL(path, config.admin), {",
    why: "A path written in this file, joined to the configured portal address, inside a try.",
  },
];

const TEST_FILE = /\.(?:test|spec|node-test)\.[cm]?[jt]sx?$/;
const NOT_SHIPPED = new Set(["node_modules", "testing", "test", "fixtures", "__tests__", "__fixtures__", "dist"]);
const SOURCE = /\.[cm]?[jt]sx?$/;
const HTTP_MODULES = new Set(["http", "https", "http2"]);
const RAW_MODULES = new Set(["net", "tls"]);
const SERVER_MAKER = /^create(?:Secure)?Server$/;
const LISTENS = new Set(["on", "once", "addListener", "prependListener", "prependOnceListener"]);
/** How a file that is handed requests names them. */
const REQUEST_NAME = /^(?:req|request|incoming|incomingMessage)$/;

/** The events a client can cause, and the wrappers that hold each. `when`
 * narrows a name other emitters use too; it gets what is known of the file
 * and of the emitter. */
const HTTP = ["holdRequests"];
const TAKEN_SOCKET = ["holdUpgrades"];
const CONNECTION = ["holdConnections", "holdCallback"];
const EVENTS = {
  request: { wrappers: HTTP },
  checkContinue: { wrappers: HTTP },
  checkExpectation: { wrappers: HTTP },
  // The same event name is how a client gets the answer to its own upgrade.
  upgrade: { wrappers: TAKEN_SOCKET, client: ["holdUpgradeAnswer", "holdCallback"] },
  connect: { wrappers: TAKEN_SOCKET, when: ({ emitter }) => emitter === "server" },
  connection: { wrappers: CONNECTION },
  secureConnection: { wrappers: CONNECTION },
  stream: { wrappers: ["holdCallback"], when: ({ uses }) => uses.has("http2") },
  message: { wrappers: ["holdDatagrams", "holdCallback"], when: ({ uses, emitter }) => (uses.has("dgram") || uses.has("ws")) && emitter !== "process" },
};

function walk(dir) {
  return readdirSync(dir).sort().flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return NOT_SHIPPED.has(name) ? [] : walk(path);
    return SOURCE.test(name) && !TEST_FILE.test(name) && !/\.d\.[cm]?ts$/.test(name) ? [path] : [];
  });
}

const visitAll = (node, visit) => {
  visit(node);
  ts.forEachChild(node, (child) => visitAll(child, visit));
};

/** The expression without what does not change its value. */
function bare(node) {
  let at = node;
  while (ts.isParenthesizedExpression(at) || ts.isAsExpression(at) || ts.isNonNullExpression(at) || ts.isSatisfiesExpression(at)) at = at.expression;
  // Compiled CommonJS calls an import as `(0, module.name)()`.
  return ts.isBinaryExpression(at) && at.operatorToken.kind === ts.SyntaxKind.CommaToken ? bare(at.right) : at;
}

/** The module a `require("x")` or `import("x")` names. */
function loadedModule(node) {
  const at = ts.isAwaitExpression(node) ? bare(node.expression) : node;
  if (!ts.isCallExpression(at) || at.arguments.length !== 1 || !ts.isStringLiteralLike(at.arguments[0])) return undefined;
  const loads = at.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(at.expression) && at.expression.text === "require");
  return loads ? at.arguments[0].text.replace(/^node:/, "") : undefined;
}

/** What a file's names stand for: imports as { module, name }, constants by
 * their initializer, and what is destructured as { from, name }. */
function namesOf(source) {
  const imports = new Map();
  const constants = new Map();
  const picked = new Map();
  // Every expression a name is given, a `let` and an assignment included:
  // what a target can travel through.
  const values = new Map();
  const functions = new Map();
  const give = (name, value) => values.set(name, [...(values.get(name) ?? []), value]);
  const uses = new Set();
  const parameters = new Set();
  visitAll(source, (node) => {
    if (ts.isImportDeclaration(node)) {
      const module = node.moduleSpecifier.text.replace(/^node:/, "");
      uses.add(module);
      const { name, namedBindings } = node.importClause ?? {};
      if (name) imports.set(name.text, { module, name: "*" });
      if (namedBindings && ts.isNamespaceImport(namedBindings)) imports.set(namedBindings.name.text, { module, name: "*" });
      if (namedBindings && ts.isNamedImports(namedBindings)) {
        for (const element of namedBindings.elements) imports.set(element.name.text, { module, name: (element.propertyName ?? element.name).text });
      }
    }
    const loaded = loadedModule(node);
    if (loaded) uses.add(loaded);
    if (ts.isFunctionDeclaration(node) && node.name) functions.set(node.name.text, node);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) give(node.left.text, node.right);
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) give(node.name.text, node.initializer);
      if (ts.isIdentifier(node.name)) { if (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) constants.set(node.name.text, node.initializer); }
      else if (ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) {
          if (ts.isIdentifier(element.name)) picked.set(element.name.text, { from: node.initializer, name: (element.propertyName ?? element.name).text });
        }
      }
    }
    if ((ts.isParameter(node) || ts.isBindingElement(node)) && ts.isIdentifier(node.name)) parameters.add(node.name.text);
  });
  return { imports, constants, picked, values, functions, uses, parameters };
}

/** What an expression names, followed through this file's aliases:
 * { module, name }, with `module` undefined when it is not known. */
function resolveName(expression, names, seen = new Set()) {
  const at = bare(expression);
  const loaded = loadedModule(at);
  if (loaded) return { module: loaded, name: "*" };
  if (ts.isPropertyAccessExpression(at) || (ts.isElementAccessExpression(at) && ts.isStringLiteralLike(at.argumentExpression))) {
    const owner = resolveName(at.expression, names, seen);
    return { module: owner?.name === "*" ? owner.module : undefined, name: ts.isPropertyAccessExpression(at) ? at.name.text : at.argumentExpression.text };
  }
  if (!ts.isIdentifier(at)) return undefined;
  if (names.imports.has(at.text)) return names.imports.get(at.text);
  if (seen.has(at.text)) return { name: at.text };
  seen.add(at.text);
  if (names.picked.has(at.text)) {
    const { from, name } = names.picked.get(at.text);
    const owner = resolveName(from, names, seen);
    return { module: owner?.name === "*" ? owner.module : undefined, name };
  }
  // A `let` is whatever it was given: a server maker, if any of it is one.
  const given = names.constants.has(at.text) ? [names.constants.get(at.text)] : names.values.get(at.text) ?? [];
  const resolved = given.map((value) => resolveName(value, names, seen)).filter(Boolean);
  return resolved.find((found) => SERVER_MAKER.test(found.name) || found.name === "URL") ?? resolved[0] ?? { name: at.text };
}

/** A call as what it calls and with what: `f.call(self, x)`, `f.apply(self,
 * [x])` and `f.bind(self, x)` call `f` with x. `opaque` when the arguments
 * cannot be read here. */
function callOf(node) {
  const callee = bare(node.expression);
  const args = [...(node.arguments ?? [])];
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(callee) || !["call", "apply", "bind"].includes(callee.name.text)) return { callee, args };
  if (callee.name.text !== "apply") return { callee: bare(callee.expression), args: args.slice(1) };
  const list = args[1] && bare(args[1]);
  return { callee: bare(callee.expression), args: list && ts.isArrayLiteralExpression(list) ? [...list.elements] : [], opaque: Boolean(list) && !ts.isArrayLiteralExpression(list) };
}

/** What a call or `new` makes: "http", "raw", "datagram" or undefined. */
function madeBy(node, names) {
  const made = resolveName(callOf(node).callee, names);
  if (!made) return undefined;
  const { module, name } = made;
  if (ts.isNewExpression(node)) {
    if (name !== "Server" || !(HTTP_MODULES.has(module) || RAW_MODULES.has(module))) return undefined;
  } else if (name === "createSocket" && (module === "dgram" || module === undefined)) return "datagram";
  else if (!SERVER_MAKER.test(name)) return undefined;
  // A maker that arrives another way (a parameter) is taken for an HTTP one.
  return RAW_MODULES.has(module) ? "raw" : "http";
}

const WRAPPER_OF = { http: "holdRequests", raw: "holdConnections", datagram: "holdDatagrams" };

/** Every finding in one file: { file, line, rule, message, text }. */
export function findListeners(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const names = namesOf(source);
  const { imports, constants, picked, values, functions, uses } = names;
  const found = [];
  const lines = text.split(/\r?\n/);
  const report = (node, rule, message) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    found.push({ file, line, rule, message, text: lines[line - 1].trim() });
  };

  const constantOf = (node) => {
    const value = node && bare(node);
    return value && ts.isIdentifier(value) && constants.has(value.text) ? bare(constants.get(value.text)) : value;
  };
  /** Whether a failure handed to this goes nowhere: a function written here
   * that never looks at the error it is given. */
  const ignores = (log) => {
    const value = constantOf(log);
    const written = value && ts.isIdentifier(value) ? functions.get(value.text) : value;
    if (!written || !(ts.isArrowFunction(written) || ts.isFunctionExpression(written) || ts.isFunctionDeclaration(written)) || !written.body) return false;
    const error = written.parameters[0]?.name;
    if (!error || !ts.isIdentifier(error)) return true;
    let used = false;
    visitAll(written.body, (node) => { if (ts.isIdentifier(node) && node.text === error.text) used = true; });
    return !used;
  };
  /** What is wrong with a handler that should be held, or null. */
  const unheld = (argument, wrappers) => {
    const value = constantOf(argument);
    const from = value && ts.isCallExpression(value) && ts.isIdentifier(value.expression) ? imports.get(value.expression.text) : undefined;
    if (!wrappers.includes(from?.name) || !/(?:^|\/)request-listener\.mjs$/.test(from.module)) return `is not wrapped by ${wrappers.join(" or ")} (shared/request-listener.mjs)`;
    return ignores(value.arguments.at(-1)) ? "is held by something that drops the error instead of logging it" : null;
  };
  /** What emits an event, as far as this file says. */
  const emitterOf = (node) => {
    const at = bare(node);
    if (ts.isIdentifier(at) && /^(?:process|parentPort)$/.test(at.text)) return "process";
    const value = constantOf(at);
    if (value && (ts.isCallExpression(value) || ts.isNewExpression(value))) {
      if (["http", "raw"].includes(madeBy(value, names))) return "server";
      if (/^(?:request|get)$|Request$/.test(resolveName(value.expression, names)?.name ?? "")) return "client";
    }
    const name = ts.isPropertyAccessExpression(at) ? at.name.text : ts.isIdentifier(at) ? at.text : "";
    return /(?:server|listener|gateway)$/i.test(name) ? "server" : undefined;
  };

  let listens = false;
  visitAll(source, (node) => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const { args, opaque } = callOf(node);
      const made = madeBy(node, names);
      if (made) listens = true;
      const last = args.at(-1);
      // Options, or a socket type, and no handler.
      const none = !last || (args.length === 1 && (ts.isObjectLiteralExpression(bare(last)) || ts.isStringLiteralLike(bare(last))));
      const wrong = made && (opaque ? "cannot be read here" : none ? null : unheld(last, [WRAPPER_OF[made]]));
      if (wrong) report(node, "server handler", `this server's handler ${wrong}, so a request that fails is left without an answer.`);
      if (ts.isNewExpression(node) && resolveName(node.expression, names)?.name === "WebSocketServer" && !/\bnoServer:\s*true\b/.test(args[0]?.getText(source) ?? "")) {
        report(node, "server handler", "this WebSocketServer listens by itself, where nothing holds its upgrades. Give it `noServer: true` and take the socket from an upgrade listener wrapped by holdUpgrades.");
      }
    }
    if (!ts.isCallExpression(node)) return;
    const called = callOf(node);
    let { callee, args } = called;
    // `on(server, "request", ...)` and `once(...)` of node:events listen too.
    const events = resolveName(callee, names);
    const helper = events?.module === "events" && LISTENS.has(events.name);
    const emits = helper ? args[0] : callee.expression;
    if (helper) args = args.slice(1);
    if (args.length < (helper ? 1 : 2)) return;
    const method = helper ? events.name : ts.isPropertyAccessExpression(callee) ? callee.name.text
      : ts.isElementAccessExpression(callee) ? constantOf(callee.argumentExpression)?.text : undefined;
    if (!LISTENS.has(method)) return;
    const eventNode = constantOf(args[0]);
    const event = eventNode && ts.isStringLiteralLike(eventNode) ? eventNode.text : undefined;
    if (!event || !Object.hasOwn(EVENTS, event)) return;
    const { wrappers, client, when } = EVENTS[event];
    const emitter = emitterOf(emits);
    if (when && !when({ uses, emitter })) return;
    listens = true;
    const accepted = client && emitter === "client" ? client : wrappers;
    const wrong = unheld(args[1], accepted);
    if (wrong) report(node, `${event} listener`, `this "${event}" listener ${wrong}, so a client whose request fails in it is left without an answer.`);
  });

  // A file is handed requests when it takes one by name, or their types.
  const handed = [...names.parameters].some((name) => REQUEST_NAME.test(name))
    || [...imports.values()].some(({ module, name }) => HTTP_MODULES.has(module) && /^(?:IncomingMessage|ServerResponse|RequestListener)$/.test(name));
  const written = (node) => {
    const value = constantOf(node);
    return value && ts.isStringLiteralLike(value);
  };
  const isRequest = (node) => ts.isIdentifier(bare(node)) && REQUEST_NAME.test(bare(node).text);
  /** Whether this carries a request's target: `req.url` itself, or a name that
   * was given it. What a call returned is that function's business. */
  const namesTarget = (expression, seen = new Set()) => {
    let reads = false;
    const visit = (node) => {
      if (reads || (ts.isCallExpression(node) && node !== expression && !ts.isPropertyAccessExpression(node.expression))) return;
      if (ts.isPropertyAccessExpression(node)) {
        if (node.name.text === "url" && isRequest(node.expression)) reads = true;
        // `target.slice(1)` still carries it; `flow.address` is something else.
        else if (ts.isCallExpression(node.parent) && node.parent.expression === node) visit(node.expression);
        return;
      }
      if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
        if (node.argumentExpression.text === "url" && isRequest(node.expression)) reads = true;
        return;
      }
      if (ts.isIdentifier(node) && !seen.has(node.text)) {
        seen.add(node.text);
        const from = picked.get(node.text);
        if (from?.name === "url" && isRequest(from.from)) reads = true;
        else if ((values.get(node.text) ?? []).some((value) => namesTarget(value, seen))) reads = true;
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(bare(expression));
    return reads;
  };
  /** `URL`, also as `globalThis.URL`, `node:url`'s, or another name for it. */
  const isUrl = (node) => resolveName(node, names)?.name === "URL";
  visitAll(source, (node) => {
    const parses = (ts.isNewExpression(node) && isUrl(node.expression))
      || (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "parse"
        && (isUrl(node.expression.expression) || resolveName(node.expression.expression, names)?.module === "url"));
    const [address, base] = parses ? node.arguments ?? [] : [];
    if (!address || written(address)) return;
    if (namesTarget(address) || (base && (listens || handed))) {
      report(node, "target parse", "an address is parsed on a base in a file that receives requests. A request's target is read with readRequestTarget (shared/request-target.mjs), which cannot throw and keeps this server's own origin. List it in EXCEPTIONS if it never holds one.");
    }
  });
  return found;
}

export function checkRequestListeners({ root: base, roots = ROOTS, exceptions = EXCEPTIONS }) {
  const files = roots.flatMap((folder) => (existsSync(join(base, folder)) ? walk(join(base, folder)) : []));
  const found = files.flatMap((path) => findListeners(relative(base, path).split(sep).join("/"), readFileSync(path, "utf8")));
  const messages = [];
  // Each exception lets one site through: the same line twice needs two.
  const left = [...found];
  for (const { file, rule, line, why } of exceptions) {
    if (!why?.trim()) messages.push(`Exception ${file} (${rule}): needs a reason.`);
    const at = left.findIndex((hit) => hit.file === file && hit.rule === rule && hit.text === line);
    if (at < 0) messages.push(`Exception ${file} (${rule}): no longer found at ${JSON.stringify(line)}. Correct EXCEPTIONS in scripts/check-request-listeners.mjs.`);
    else left.splice(at, 1);
  }
  const violations = left;
  messages.push(...violations.map((hit) => `${hit.file}:${hit.line}: ${hit.message}`));
  return { ok: messages.length === 0, violations, messages, files: files.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkRequestListeners({ root });
  if (!result.ok) {
    for (const message of result.messages) console.error(message);
    process.exit(1);
  }
  console.log(`Checked the way in, in ${result.files} files: server, upgrade, connection and datagram handlers are held, so a client whose request fails gets an answer, and no request target is parsed by hand (${EXCEPTIONS.length} listed exceptions).`);
  console.log("Not checked: callbacks that run after a handler returned (timers, \"data\" and \"end\" events, detached promises). The last-resort handler logs an error there and restarts the server.");
}
