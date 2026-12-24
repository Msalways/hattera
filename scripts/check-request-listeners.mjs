// A failure inside one request never ends the process, and no listener takes
// a request's target on trust.
//
//   node scripts/check-request-listeners.mjs
//
// Node ignores what a listener returns, so a throw or a rejection in one
// stops the server for everyone. In the shipped code under ROOTS this fails on
//   - an HTTP server whose request handler is not wrapped by holdRequests, a
//     "request" listener that is not, or a raw (node:net, node:tls) server
//     whose connection handler is not wrapped by holdConnections,
//   - an "upgrade" listener not wrapped by holdUpgrades. `once("upgrade")` is
//     how a client waits for the one answer to its own request, and is not a
//     listener, and
//   - a request's target parsed by hand instead of by readRequestTarget.
// The wrappers are shared/request-listener.mjs, the reader is
// shared/request-target.mjs. A handler is passed as the wrapper's call itself,
// or as a constant of the same file that holds one, so a reader of the
// listener sees that it is held.
//
// It reads one file at a time. It cannot see a target handed to a function
// under a name that does not say so, nor a throw in a callback that runs after
// the handler returned; holdAnswer is for the latter.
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
];

const TEST_FILE = /\.(?:test|spec|node-test)\.[cm]?[jt]sx?$/;
const NOT_SHIPPED = new Set(["node_modules", "testing", "test", "fixtures", "__tests__", "__fixtures__", "dist"]);
const SOURCE = /\.[cm]?[jt]sx?$/;
const HTTP_MODULES = new Set(["http", "https", "http2"]);
const RAW_MODULES = new Set(["net", "tls"]);
const SERVER_MAKER = /^create(?:Secure)?Server$/;
const LISTENS = new Set(["on", "addListener", "prependListener"]);
const REQUEST_NAME = /^(?:req|request|incoming|incomingMessage)$/;
const TARGET_NAME = /^(?:req|request|incoming)_?(?:Url|URL|Target)$/;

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

/** What a file's names stand for: imports as { module, name }, and constants
 * by their initializer. */
function namesOf(source) {
  const imports = new Map();
  const constants = new Map();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause) continue;
    const module = statement.moduleSpecifier.text.replace(/^node:/, "");
    const { name, namedBindings } = statement.importClause;
    if (name) imports.set(name.text, { module, name: "*" });
    if (namedBindings && ts.isNamespaceImport(namedBindings)) imports.set(namedBindings.name.text, { module, name: "*" });
    if (namedBindings && ts.isNamedImports(namedBindings)) {
      for (const element of namedBindings.elements) imports.set(element.name.text, { module, name: (element.propertyName ?? element.name).text });
    }
  }
  visitAll(source, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) {
      constants.set(node.name.text, node.initializer);
    }
  });
  return { imports, constants };
}

/** Which kind of server a call or `new` makes: "http", "raw" or undefined. */
function serverKind(node, imports) {
  const callee = bare(node.expression);
  const property = ts.isPropertyAccessExpression(callee);
  if (!property && !ts.isIdentifier(callee)) return undefined;
  const from = property ? (ts.isIdentifier(callee.expression) ? imports.get(callee.expression.text) : undefined) : imports.get(callee.text);
  const name = property ? callee.name.text : from?.name ?? callee.text;
  const known = from && (HTTP_MODULES.has(from.module) || RAW_MODULES.has(from.module));
  if (ts.isNewExpression(node) ? !(known && name === "Server") : !SERVER_MAKER.test(name)) return undefined;
  // A maker that arrives another way (a parameter, a compiled import) is an
  // HTTP server until its handler shows otherwise.
  return from && RAW_MODULES.has(from.module) ? "raw" : "http";
}

/** Every finding in one file: { file, line, rule, message }. */
export function findListeners(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const { imports, constants } = namesOf(source);
  const found = [];
  const report = (node, rule, message) => found.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, rule, message });

  const heldBy = (argument, wrapper) => {
    let value = argument && bare(argument);
    if (value && ts.isIdentifier(value) && constants.has(value.text)) value = bare(constants.get(value.text));
    if (!value || !ts.isCallExpression(value) || !ts.isIdentifier(value.expression)) return false;
    const from = imports.get(value.expression.text);
    return from?.name === wrapper && /(?:^|\/)request-listener\.mjs$/.test(from.module);
  };

  /** Whether this expression reads a request's target, directly or through a
   * constant of this file. */
  const readsTarget = (expression, seen = new Set()) => {
    let reads = false;
    visitAll(expression, (node) => {
      if (reads) return;
      if (ts.isPropertyAccessExpression(node) && node.name.text === "url") {
        const owner = bare(node.expression);
        reads = ts.isIdentifier(owner) && REQUEST_NAME.test(owner.text);
      } else if (ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
        if (TARGET_NAME.test(node.text)) reads = true;
        else if (constants.has(node.text) && !seen.has(node.text)) {
          seen.add(node.text);
          const value = bare(constants.get(node.text));
          // `const raw = req.url ?? "/"` carries the target; a constant made
          // by a call holds whatever that call returned.
          if (ts.isPropertyAccessExpression(value) || ts.isBinaryExpression(value) || ts.isTemplateExpression(value)) reads = readsTarget(value, seen);
        }
      }
    });
    return reads;
  };

  visitAll(source, (node) => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const args = node.arguments ?? [];
      const kind = serverKind(node, imports);
      const optionsOnly = args.length === 1 && ts.isObjectLiteralExpression(bare(args[0]));
      if (kind && args.length && !optionsOnly) {
        const wrapper = kind === "raw" ? "holdConnections" : "holdRequests";
        if (!heldBy(args.at(-1), wrapper)) report(node, "server handler", `this server's handler is not wrapped by ${wrapper} (shared/request-listener.mjs), so one failing request ends the process.`);
      }
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.arguments.length >= 2 && ts.isStringLiteralLike(node.arguments[0])) {
      const method = node.expression.name.text;
      const event = node.arguments[0].text;
      if (event === "request" && (LISTENS.has(method) || method === "once") && !heldBy(node.arguments[1], "holdRequests")) {
        report(node, "request listener", "this \"request\" listener is not wrapped by holdRequests (shared/request-listener.mjs), so one failing request ends the process.");
      }
      if (event === "upgrade" && LISTENS.has(method) && !heldBy(node.arguments[1], "holdUpgrades")) {
        report(node, "upgrade listener", "this \"upgrade\" listener is not wrapped by holdUpgrades (shared/request-listener.mjs), so one failing upgrade, or a client that resets it, ends the process.");
      }
    }
    const parses = (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL")
      || (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "parse" && /^(?:URL|url)$/.test(node.expression.expression.getText(source)));
    if (parses && node.arguments?.length && readsTarget(node.arguments[0])) {
      report(node, "target parse", "a request's target is parsed by hand. Read it with readRequestTarget (shared/request-target.mjs), which cannot throw and keeps this server's own origin.");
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
  console.log(`Every listener in ${result.files} files holds its requests and reads their target safely (${EXCEPTIONS.length} listed exception).`);
}
