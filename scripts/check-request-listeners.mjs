// A failure inside one request, connection or packet never ends the process,
// and no listener takes a request's target on trust.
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
// a throw in a callback that runs after its handler returned: holdCallback,
// holdAnswer and holdUpgradeAnswer are for those.
//
// EXCEPTIONS names each known site with a reason and a count. A count that no
// longer matches fails too, so the list can only say what is true.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ROOTS = ["server", "companion", "electron", "enterprise", "shared"];

/** { file, rule, count, why }. */
export const EXCEPTIONS = [
  {
    file: "electron/vendor/electron-updater.cjs",
    rule: "request listener",
    count: 1,
    why: "Generated from the electron-updater package by scripts/bundle-updater.mjs, so an edit is lost. It listens on loopback only while macOS takes over a downloaded update, and compares the target as text without parsing it.",
  },
  {
    file: "server/mcp-http.ts",
    rule: "target parse",
    count: 1,
    why: "The endpoint an MCP server names for itself, read in this client's own try and refused on failure; its Request parameter is fetch's, not one received.",
  },
  {
    file: "enterprise/server/workspace-access.ts",
    rule: "target parse",
    count: 1,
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
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) { if (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) constants.set(node.name.text, node.initializer); }
      else if (ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) {
          if (ts.isIdentifier(element.name)) picked.set(element.name.text, { from: node.initializer, name: (element.propertyName ?? element.name).text });
        }
      }
    }
    if ((ts.isParameter(node) || ts.isBindingElement(node)) && ts.isIdentifier(node.name)) parameters.add(node.name.text);
  });
  return { imports, constants, picked, uses, parameters };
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
  const value = names.constants.get(at.text);
  return (value && resolveName(value, names, seen)) ?? { name: at.text };
}

/** What a call or `new` makes: "http", "raw", "datagram" or undefined. */
function madeBy(node, names) {
  const made = resolveName(node.expression, names);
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

/** Every finding in one file: { file, line, rule, message }. */
export function findListeners(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const names = namesOf(source);
  const { imports, constants, uses } = names;
  const found = [];
  const report = (node, rule, message) => found.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, rule, message });

  const constantOf = (node) => {
    const value = node && bare(node);
    return value && ts.isIdentifier(value) && constants.has(value.text) ? bare(constants.get(value.text)) : value;
  };
  const heldBy = (argument, wrappers) => {
    const value = constantOf(argument);
    if (!value || !ts.isCallExpression(value) || !ts.isIdentifier(value.expression)) return false;
    const from = imports.get(value.expression.text);
    return wrappers.includes(from?.name) && /(?:^|\/)request-listener\.mjs$/.test(from.module);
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
      const args = node.arguments ?? [];
      const made = madeBy(node, names);
      if (made) listens = true;
      const last = args.at(-1);
      // Options, or a socket type, and no handler.
      const none = !last || (args.length === 1 && (ts.isObjectLiteralExpression(bare(last)) || ts.isStringLiteralLike(bare(last))));
      if (made && !none && !heldBy(last, [WRAPPER_OF[made]])) {
        report(node, "server handler", `this server's handler is not wrapped by ${WRAPPER_OF[made]} (shared/request-listener.mjs), so one failing request ends the process.`);
      }
      if (ts.isNewExpression(node) && resolveName(node.expression, names)?.name === "WebSocketServer" && !/\bnoServer:\s*true\b/.test(args[0]?.getText(source) ?? "")) {
        report(node, "server handler", "this WebSocketServer listens by itself, where nothing holds its upgrades. Give it `noServer: true` and take the socket from an upgrade listener wrapped by holdUpgrades.");
      }
    }
    if (!ts.isCallExpression(node) || node.arguments.length < 2) return;
    const callee = bare(node.expression);
    const method = ts.isPropertyAccessExpression(callee) ? callee.name.text
      : ts.isElementAccessExpression(callee) ? constantOf(callee.argumentExpression)?.text : undefined;
    if (!LISTENS.has(method)) return;
    const eventNode = constantOf(node.arguments[0]);
    const event = eventNode && ts.isStringLiteralLike(eventNode) ? eventNode.text : undefined;
    if (!event || !Object.hasOwn(EVENTS, event)) return;
    const { wrappers, client, when } = EVENTS[event];
    const emitter = emitterOf(callee.expression);
    if (when && !when({ uses, emitter })) return;
    listens = true;
    const accepted = client && emitter === "client" ? client : wrappers;
    if (!heldBy(node.arguments[1], accepted)) {
      report(node, `${event} listener`, `this "${event}" listener is not wrapped by ${accepted.join(" or ")} (shared/request-listener.mjs), so one failure in it ends the process.`);
    }
  });

  // A file is handed requests when it takes one by name, or their types.
  const handed = [...names.parameters].some((name) => REQUEST_NAME.test(name))
    || [...imports.values()].some(({ module, name }) => HTTP_MODULES.has(module) && /^(?:IncomingMessage|ServerResponse|RequestListener)$/.test(name));
  const written = (node) => {
    const value = constantOf(node);
    return value && ts.isStringLiteralLike(value);
  };
  const namesTarget = (expression) => {
    let reads = false;
    visitAll(expression, (node) => {
      if (!ts.isPropertyAccessExpression(node) || node.name.text !== "url") return;
      const owner = bare(node.expression);
      if (ts.isIdentifier(owner) && REQUEST_NAME.test(owner.text)) reads = true;
    });
    return reads;
  };
  visitAll(source, (node) => {
    const parses = (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL")
      || (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "parse" && /^(?:URL|url)$/.test(node.expression.expression.getText(source)));
    const [address, base] = parses ? node.arguments ?? [] : [];
    if (!address || written(address)) return;
    if (namesTarget(address) || namesTarget(constantOf(address)) || (base && (listens || handed))) {
      report(node, "target parse", "an address is parsed on a base in a file that receives requests. A request's target is read with readRequestTarget (shared/request-target.mjs), which cannot throw and keeps this server's own origin. List it in EXCEPTIONS if it never holds one.");
    }
  });
  return found;
}

export function checkRequestListeners({ root: base, roots = ROOTS, exceptions = EXCEPTIONS }) {
  const files = roots.flatMap((folder) => (existsSync(join(base, folder)) ? walk(join(base, folder)) : []));
  const found = files.flatMap((path) => findListeners(relative(base, path).split(sep).join("/"), readFileSync(path, "utf8")));
  const messages = [];
  for (const { file, rule, count, why } of exceptions) {
    if (!why?.trim()) messages.push(`Exception ${file} (${rule}): needs a reason.`);
    const now = found.filter((hit) => hit.file === file && hit.rule === rule).length;
    if (now !== count) messages.push(`Exception ${file} (${rule}): ${count} listed, ${now} found. Correct EXCEPTIONS in scripts/check-request-listeners.mjs.`);
  }
  const violations = found.filter((hit) => !exceptions.some((entry) => entry.file === hit.file && entry.rule === hit.rule));
  messages.push(...violations.map((hit) => `${hit.file}:${hit.line}: ${hit.message}`));
  return { ok: messages.length === 0, violations, messages, files: files.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkRequestListeners({ root });
  if (!result.ok) {
    for (const message of result.messages) console.error(message);
    process.exit(1);
  }
  console.log(`Every listener in ${result.files} files holds its requests and reads their target safely (${EXCEPTIONS.length} listed exceptions).`);
}
