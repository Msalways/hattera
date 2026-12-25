// No child process of Hattera's starts with the server's own environment. READ
// below says which folders and files are read; the output, which are not.
//
//   node scripts/check-child-env.mjs
//
// The server's environment holds the owner's saved provider keys, and Node
// hands all of it to a child whose `env` is left out. So every start must
// have an `env` that this check can follow, in the same file, to a function
// that builds one from an allow-list: childEnv (server/child-env.ts), the
// terminal's own, or one of the older exact lists named in APPROVED. What it
// cannot follow fails too: an `env` that comes from a caller, a helper in
// another file, a copy of process.env with names taken out. The way to fix a
// finding is to call childEnv() where the program is started.
//
// A start that has to be otherwise stands in EXCEPTIONS with its reason. An
// entry counts the starts of one function, so one more fails, and so does an
// entry that no longer matches.
//
// What is a start: a call of node:child_process's functions, however they are
// imported, renamed, promisified or kept behind `x ?? spawn`; of the
// repository's own wrappers (spawnCli, execCli); and any `.spawn(`, `.fork(`
// or `.execFile(` on an object, node-pty's among them. A start function handed
// on as a value counts as one.
//
// What it does not see:
//   - whether a name written out in `pass`, or a single `process.env.NAME` put
//     in `set`, is harmless. Those are written out where a reviewer reads them;
//     child-env.test.ts refuses known credential names in the shared lists.
//   - an environment changed after it was built by a function it was given to,
//     or a copy of process.env that reaches `set` through another file, or
//     name by name.
//   - code inside strings, and what a child itself starts.
//   - worker threads.
//   - what an exception does. It trusts the reason written there.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const STARTS = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);
/** `.exec(` on an object is a regular expression or a database. */
const MEMBER_STARTS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "fork"]);
const WRAPPERS = new Set(["spawnCli", "execCli"]);

/** The functions that build an environment from an exact list, and the file
 * each must be imported from (or be declared in). */
const APPROVED = new Map([
  ["childEnv", "server/child-env.ts"],
  ["terminalEnv", "server/terminal/env.ts"],
  ["browserRuntimeEnv", "server/browser-runtime.ts"],
  ["embedderEnv", "server/knowledge/embedder/client.ts"],
  // PATH and the variables that name a tool's home, by exact name.
  ["shellVariables", "server/workspaces/readable-places.ts"],
]);
/** Approved when what they are given is: the position of that argument. */
const ADDS_TO = new Map([
  ["identityEnv", { file: "server/workspaces/git.ts", base: 1 }],
  ["sandboxEnv", { file: "server/workspaces/sandbox.ts", base: 0 }],
]);
/** The same of an object's own method (GitKind.processEnv). */
const METHOD_ADDS_TO = new Map([["processEnv", 1]]);
/** The same file as the image has it: deploy/render/start.mjs is beside the
 * built server there. */
const BUILT = new Map([["deploy/dist-server/child-env.js", "server/child-env.ts"]]);
/** The lists in child-env.ts that `pass` may name. */
const NAMED_LISTS = new Set(["DIRECT", "DESKTOP_SESSION", "CONTAINER_CLIENT", "NETWORK", "NPM_SETTINGS"]);

/** Functions that are handed an environment and start something with it, or
 * hand it on. Inside one it counts as good, because each call of one, in any
 * file read here, must hand it a good one: argument `at`, or its property
 * `key`; `made` when that is a function that makes the environment;
 * `optional` when it may be left out, and the function then makes its own.
 * `on`: a method, by the end of the name of what it is called on. */
export const HANDED = [
  { file: "server/workspaces/checks.ts", name: "runOne", at: 3 },
  { file: "server/workspaces/checks.ts", name: "createChecks", at: 0, key: "env", made: true },
  { file: "server/workspaces/owner-setup.ts", name: "createOwnerSetup", at: 0, key: "env", made: true },
  { file: "server/workspaces/sandboxed-setup.ts", name: "createSandboxedSetup", at: 0, key: "env", made: true },
  { file: "server/workspaces/sandbox.ts", name: "open", at: 0, key: "env", on: /sandbox$/i },
  { file: "server/workspaces/readable-places.ts", name: "toolchain", at: 1 },
  { file: "server/workspaces/readable-places.ts", name: "appleTools", at: 0 },
  { file: "server/workspaces/apple-tools.ts", name: "askWith", at: 0 },
  { file: "server/mcp-bridge.ts", name: "runMcpBridge", at: 0, key: "env", optional: true },
  { file: "server/mcp-bridge.ts", name: "runLivenessProbe", at: 2, optional: true },
  { file: "server/claude-update.ts", name: "updateClaudeCli", at: 1 },
];
/** What is read: folders, and single files of folders that are not. */
export const READ = ["server", "companion/src", "deploy", "scripts/prepare-cloudflared.mjs", "electron/main.mjs", "electron/companion.mjs"];

const ENGINE = "an engine, or a question to one about its account or models: it needs its own provider's sign-in, and the code that starts it takes the others out";
const CALLER = "the environment is the caller's";
const ITSELF = "Hattera starting itself: the new process is the server, and needs what the server has";

/** `starts`: how many starts in that function are excepted. `found`: what the
 * check says of them. When it says something else, the reason was written for
 * other code, and the entry fails. */
export const EXCEPTIONS = [
  { file: "server/cli-setup.ts", in: "runSetupCli", starts: 1, why: ENGINE },
  { file: "server/drivers/acp/background-text.ts", in: "runAcpOneShot", starts: 1, why: ENGINE },
  { file: "server/drivers/acp/core.ts", in: "openSession", starts: 1, why: ENGINE },
  { file: "server/drivers/acp/core.ts", in: "snapshot", starts: 1, why: ENGINE },
  { file: "server/drivers/acp/cursor.ts", in: "execText", starts: 1, why: ENGINE },
  { file: "server/drivers/acp/cursor.ts", in: "probeCursorAuth", starts: 1, why: ENGINE },
  { file: "server/drivers/acp/cursor.ts", in: "fetchCursorModels", starts: 1, why: ENGINE },
  { file: "server/drivers/acp/cursor.ts", in: "resolveModels", starts: 1, why: ENGINE },
  { file: "server/drivers/acp/cursor.ts", in: "isAuthenticated", starts: 1, why: ENGINE },
  { file: "server/drivers/acp/cursor.ts", in: "createCursorAgentDriver", starts: 1, why: ENGINE },
  { file: "server/drivers/acp/custom.ts", in: "customSnapshot", starts: 1, why: ENGINE },
  { file: "server/drivers/acp/custom.ts", in: "checkAcpLaunch", starts: 1, why: ENGINE },
  { file: "server/drivers/acp/hermes.ts", in: "fetchHermesAcpModels", starts: 1, why: ENGINE },
  { file: "server/drivers/acp/opencode-go.ts", in: "runOpenCodeModelsVerbose", starts: 1, why: ENGINE },
  { file: "server/drivers/acp/opencode-go.ts", in: "probeOpenCodeSession", starts: 1, why: ENGINE },
  { file: "server/drivers/antigravity-acp.ts", in: "new AntigravityAcpClient", starts: 1, why: ENGINE },
  { file: "server/drivers/claude-login-auth.ts", in: "logout", starts: 1, why: ENGINE },
  { file: "server/drivers/claude-login-auth.ts", in: "authStatus", starts: 1, why: ENGINE },
  { file: "server/drivers/claude-login-auth.ts", in: "login", starts: 1, why: ENGINE },
  { file: "server/drivers/claude-models.ts", in: "listClaudeCliModels", starts: 1, why: ENGINE },
  { file: "server/drivers/claude.ts", in: "claudeAuthStatus", starts: 1, why: ENGINE },
  { file: "server/drivers/claude.ts", in: "claudeSignedIn", starts: 1, why: ENGINE },
  { file: "server/drivers/claude.ts", in: "readCliVersion", starts: 1, why: ENGINE },
  { file: "server/drivers/claude.ts", in: "readCliHelp", starts: 1, why: ENGINE },
  { file: "server/drivers/claude.ts", in: "sendTurn", starts: 1, why: ENGINE },
  { file: "server/drivers/claude.ts", in: "claudeOneShot", starts: 1, why: ENGINE },
  { file: "server/drivers/codex-catalog.ts", in: "readCodexAppServerModelCatalog", starts: 1, why: ENGINE },
  { file: "server/drivers/codex-identity.ts", in: "codexAccountRequests", starts: 1, why: ENGINE },
  { file: "server/drivers/codex.ts", in: "runCodexReview", starts: 1, why: ENGINE },
  { file: "server/drivers/codex.ts", in: "launchAttempt", starts: 1, why: ENGINE },
  { file: "server/drivers/codex.ts", in: "snapshot", starts: 2, why: ENGINE },
  { file: "server/drivers/device-auth.ts", in: "exec", starts: 1, why: ENGINE },
  { file: "server/drivers/device-auth.ts", in: "run", starts: 1, why: ENGINE },
  { file: "server/drivers/pi.ts", in: "fetchPiModels", starts: 1, why: ENGINE },
  { file: "server/drivers/pi.ts", in: "updatePiModelCatalog", starts: 1, why: ENGINE },
  { file: "server/drivers/pi.ts", in: "piReview", starts: 1, why: ENGINE },
  { file: "server/drivers/pi.ts", in: "sendTurn", starts: 1, why: ENGINE },
  { file: "server/drivers/pi.ts", in: "snapshot", starts: 1, why: ENGINE },
  { file: "server/mcp-gate.ts", in: "(file)", starts: 1, why: "a configured MCP server under an engine: its environment is the engine's, and follows the engines' own list" },
  { file: "server/drivers/pi-mcp-extension.ts", in: "new StdioMcp", starts: 1, why: "a configured MCP server under an engine: its environment is the engine's, and follows the engines' own list" },
  { file: "server/procs.ts", in: "spawnCli", starts: 1, found: "no env is seen: its options come from elsewhere", why: `${CALLER}: typed as required, and each caller is a start of its own here` },
  { file: "server/procs.ts", in: "execCli", starts: 1, found: "no env is seen: its options come from elsewhere", why: `${CALLER}: typed as required, and each caller is a start of its own here` },
  { file: "server/workspaces/sandbox.ts", in: "open", starts: 1, found: "it comes from elsewhere (owners)", why: "what the sandbox was opened with, which HANDED checks, and PATH and the tools' homes as the login shell says them (shellVariables, by exact name)" },
  { file: "server/runtime.ts", in: "spawn", starts: 1, found: "it comes from elsewhere (shell.env)", why: `${CALLER}: the Terminal tab's shell, from terminalShell (terminal/env.ts), the list childEnv is built on` },
  { file: "server/terminal/sessions.ts", in: "open", starts: 1, found: "no env is seen: its options come from elsewhere", why: `${CALLER}: the same shell, on its way to runtime.ts` },
  { file: "server/knowledge/embedder/client.ts", in: "start", starts: 1, why: "no start of its own: forkEmbedder, above it, with embedderEnv" },
  { file: "server/browser-engine.ts", in: "run", starts: 1, why: "its own exact list, HOST_ENV, from browserRuntimeEnv in runtime.ts and browser-live.ts, less the names that would launch a browser" },
  { file: "server/claude-update.ts", in: "updateClaudeCli", starts: 2, found: "the start function is handed on, and what env it is called with is not seen here", why: "to run in the same file, which the check follows, with the env updateClaudeCli was handed" },
  { file: "deploy/render/start.mjs", in: "(file)", starts: 1, why: ITSELF },
  { file: "electron/main.mjs", in: "startServerOn", starts: 1, why: ITSELF },
  { file: "electron/companion.mjs", in: "start", starts: 1, why: "Hattera's own companion process. Electron's main process runs unbundled and cannot load server/child-env.ts in the packaged app" },
  { file: "server/cli.ts", in: "runServe", starts: 1, why: ITSELF },
  { file: "server/web-launcher.ts", in: "launchLocalWeb", starts: 1, why: ITSELF },
  { file: "server/server-launcher.ts", in: "(file)", starts: 1, why: ITSELF },
  { file: "server/cloud-home-start.ts", in: "spawnWithSecrets", starts: 1, why: `${ITSELF}; its secrets go over a pipe and its names through serverEnvironmentAllowed` },
  { file: "server/cloud-home-start.ts", in: "startCloudHome", starts: 1, why: "its own exact list: PATH, HOME, two folders and the public host, for the edge proxy" },
];

const TEST_FILE = /\.(?:test|spec|node-test)\.[cm]?[jt]sx?$/;
const SOURCE = /\.[cm]?[jt]s$/;

const unwrap = (node) => {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node) || ts.isAwaitExpression(node))) node = node.expression;
  return node;
};
const isEither = (node) => ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind);
const isFunction = (node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isAccessor(node);
const named = (name) => (name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : undefined);

function walkTree(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walkTree(child, visit));
}

/** Every start in one file: { line, in, call, problem }, `problem` null when
 * its environment is followed to an approved function. */
export function childStarts(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("s") && !file.endsWith("ts") ? ts.ScriptKind.JS : ts.ScriptKind.TS);
  const starters = new Set();
  const namespaces = new Set();
  const starterProps = new Set();
  /** Local name to the name and file it was imported as and from. */
  const imported = new Map();
  /** Local name of a whole file's exports to that file. */
  const files = new Map();
  /** Names `process` and its environment are imported as. */
  const processNames = new Set(["process"]);
  const envNames = new Set();
  const fromChildProcess = (specifier) => /^(?:node:)?child_process$/.test(specifier);

  const bindNames = (pattern) => {
    for (const element of pattern.elements) {
      const original = named(element.propertyName) ?? named(element.name);
      if (STARTS.has(original) && ts.isIdentifier(element.name)) starters.add(element.name.text);
    }
  };
  const loadsChildProcess = (node) => {
    node = unwrap(node);
    return node && ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === "require")
      && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) && fromChildProcess(node.arguments[0].text);
  };
  walkTree(source, (node) => {
    if (ts.isImportDeclaration(node) && node.importClause && !node.importClause.isTypeOnly) {
      const specifier = node.moduleSpecifier.text;
      const { name, namedBindings } = node.importClause;
      if (fromChildProcess(specifier) && name) namespaces.add(name.text);
      if (/^(?:node:)?process$/.test(specifier)) {
        if (name) processNames.add(name.text);
        if (namedBindings && ts.isNamespaceImport(namedBindings)) processNames.add(namedBindings.name.text);
        else for (const element of namedBindings?.elements ?? []) if ((element.propertyName ?? element.name).text === "env") envNames.add(element.name.text);
      }
      if (namedBindings && ts.isNamespaceImport(namedBindings)) {
        if (specifier.startsWith(".")) files.set(namedBindings.name.text, posix.join(posix.dirname(file), specifier));
        if (fromChildProcess(specifier)) namespaces.add(namedBindings.name.text);
      } else if (namedBindings) {
        for (const element of namedBindings.elements) {
          const original = (element.propertyName ?? element.name).text;
          imported.set(element.name.text, { name: original, from: specifier });
          if ((fromChildProcess(specifier) && STARTS.has(original)) || (WRAPPERS.has(original) && /(?:^|\/)procs\.[jt]s$/.test(specifier))) starters.add(element.name.text);
        }
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer && loadsChildProcess(node.initializer)) {
      if (ts.isObjectBindingPattern(node.name)) bindNames(node.name);
      else if (ts.isIdentifier(node.name)) namespaces.add(node.name.text);
    } else if (ts.isFunctionDeclaration(node) && WRAPPERS.has(named(node.name))) starters.add(node.name.text);
  });

  const isStarter = (node) => {
    node = unwrap(node);
    if (!node) return false;
    if (ts.isIdentifier(node)) return starters.has(node.text);
    if (ts.isPropertyAccessExpression(node)) return (ts.isIdentifier(node.expression) && namespaces.has(node.expression.text) && STARTS.has(node.name.text)) || (starterProps.has(node.name.text) && !ts.isCallExpression(node.parent));
    if (ts.isCallExpression(node)) return /(?:^|\.)promisify$/.test(node.expression.getText(source)) && isStarter(node.arguments[0]);
    if (isEither(node)) return isStarter(node.left) || isStarter(node.right);
    return ts.isConditionalExpression(node) && (isStarter(node.whenTrue) || isStarter(node.whenFalse));
  };
  // Names a start function is kept under, until no more turn up.
  for (let known = -1; known !== starters.size + starterProps.size;) {
    known = starters.size + starterProps.size;
    walkTree(source, (node) => {
      if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) && node.initializer && ts.isIdentifier(node.name) && isStarter(node.initializer)) starters.add(node.name.text);
      else if ((ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) && node.initializer && named(node.name) && isStarter(node.initializer)) starterProps.add(named(node.name));
      else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && isStarter(node.right)) {
        if (ts.isIdentifier(node.left)) starters.add(node.left.text);
        else if (ts.isPropertyAccessExpression(node.left)) starterProps.add(node.left.name.text);
      }
    });
  }

  // ── Following an expression to where it was made ──
  const declared = (name, from) => {
    for (let scope = from.parent; scope; scope = scope.parent) {
      if (isFunction(scope)) {
        for (const parameter of scope.parameters) {
          if (ts.isIdentifier(parameter.name) && parameter.name.text === name) return parameter;
          if (!ts.isIdentifier(parameter.name)) for (const element of parameter.name.elements) if (ts.isBindingElement(element) && named(element.name) === name) return element;
        }
      }
      const statements = ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isCaseOrDefaultClause(scope) ? scope.statements : [];
      for (const statement of statements) {
        if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) ? declaration.name.text === name : false) return declaration;
          if (!ts.isIdentifier(declaration.name)) for (const element of declaration.name.elements) if (ts.isBindingElement(element) && named(element.name) === name) return element;
        }
      }
    }
    return undefined;
  };
  /** `process`, by whatever name, and its `env`. */
  const isProcess = (node, depth = 0) => {
    node = unwrap(node);
    if (!node || depth > 3) return false;
    if (ts.isPropertyAccessExpression(node)) return node.name.text === "process" && /^(?:globalThis|global|window|self)$/.test(node.expression.getText(source));
    if (!ts.isIdentifier(node)) return false;
    const declaration = declared(node.text, node);
    return declaration ? ts.isVariableDeclaration(declaration) && isProcess(declaration.initializer, depth + 1) : processNames.has(node.text);
  };
  const isProcessEnv = (node) => (ts.isPropertyAccessExpression(node) && node.name.text === "env" && isProcess(node.expression))
    || (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "env" && isProcess(node.expression))
    || (ts.isIdentifier(node) && envNames.has(node.text) && !declared(node.text, node));
  /** The file a name was imported from, or this one. */
  const homeOf = (origin) => {
    if (!origin) return file;
    const path = origin.from.startsWith(".") ? posix.join(posix.dirname(file), origin.from) : origin.from;
    return BUILT.get(path) ?? path;
  };
  const functionOf = (declaration) => {
    if (!declaration) return undefined;
    if (ts.isFunctionDeclaration(declaration)) return declaration;
    const made = ts.isVariableDeclaration(declaration) ? unwrap(declaration.initializer) : undefined;
    return made && isFunction(made) ? made : undefined;
  };
  const returned = (fn) => {
    if (fn.body && !ts.isBlock(fn.body)) return [fn.body];
    const found = [];
    const visit = (node) => {
      if (ts.isReturnStatement(node) && node.expression) found.push(node.expression);
      else if (!isFunction(node)) ts.forEachChild(node, visit);
    };
    if (fn.body) ts.forEachChild(fn.body, visit);
    return found;
  };
  const enclosing = (node) => {
    while (node && !isFunction(node) && !ts.isSourceFile(node)) node = node.parent;
    return node;
  };
  /** Whether process.env as a whole is in the expression, or in what its
   * names were made from. */
  const holdsAll = (node, depth = 0) => {
    let found = false;
    const visit = (part) => {
      if (found || depth > 6) return;
      if (isProcessEnv(part)) {
        const up = part.parent;
        found = !((ts.isPropertyAccessExpression(up) || ts.isElementAccessExpression(up)) && up.expression === part);
        return;
      }
      if (ts.isCallExpression(part) && approved(part) !== undefined) return;
      if (ts.isPropertyAccessExpression(part)) return visit(part.expression);
      if (ts.isPropertyAssignment(part)) return visit(part.initializer);
      if (ts.isIdentifier(part)) {
        const declaration = declared(part.text, part);
        if (declaration?.initializer && !isFunction(unwrap(declaration.initializer))) found = holdsAll(declaration.initializer, depth + 1);
        else if (declaration && ts.isBindingElement(declaration)) {
          let up = declaration.parent;
          while (up && !ts.isVariableDeclaration(up) && !ts.isParameter(up)) up = up.parent;
          const taken = named(declaration.propertyName) ?? named(declaration.name);
          if (up?.initializer) found = isProcess(up.initializer) ? taken === "env" : holdsAll(up.initializer, depth + 1);
        }
        return;
      }
      ts.forEachChild(part, visit);
    };
    visit(node);
    return found;
  };
  /** For a call of an approved function: null, or what is wrong with it.
   * undefined for any other call. */
  function approved(call) {
    if (ts.isPropertyAccessExpression(call.expression) && METHOD_ADDS_TO.has(call.expression.name.text)) {
      const base = call.arguments[METHOD_ADDS_TO.get(call.expression.name.text)];
      return base ? unclean(base) : `${call.expression.name.text}() is called without the environment it adds to`;
    }
    if (!ts.isIdentifier(call.expression)) return undefined;
    const origin = imported.get(call.expression.text);
    const name = origin?.name ?? call.expression.text;
    const isFrom = (expected) => homeOf(origin) === expected;
    if (APPROVED.has(name) && isFrom(APPROVED.get(name))) {
      const options = name === "childEnv" ? call.arguments[0] : undefined;
      if (options && !writtenOut(options)) return "childEnv() is given options that are not written out where it is called";
      if (options && !property(options, "pass").every((pass) => namesWrittenOut(pass))) return "childEnv() is given names to pass that are not written out: a list of names, or one of the lists in child-env.ts";
      const given = options ? property(options, "set") : name === "childEnv" || name === "terminalEnv" ? [] : [...call.arguments];
      return given.some((part) => holdsAll(part)) ? `${name}() is given all of process.env to set` : null;
    }
    const adds = ADDS_TO.get(name);
    if (!adds || !isFrom(adds.file)) return undefined;
    const base = call.arguments[adds.base];
    return base ? unclean(base) : `${name}() is called without the environment it adds to`;
  }
  /** Whether what an object holds can be read here. */
  function writtenOut(node, depth = 0) {
    node = unwrap(node);
    if (!node || depth > 6) return false;
    if (ts.isObjectLiteralExpression(node)) return node.properties.every((part) => (ts.isSpreadAssignment(part) ? writtenOut(part.expression, depth + 1) : !ts.isComputedPropertyName(part.name)));
    if (ts.isConditionalExpression(node)) return writtenOut(node.whenTrue, depth + 1) && writtenOut(node.whenFalse, depth + 1);
    const declaration = ts.isIdentifier(node) ? declared(node.text, node) : undefined;
    return declaration !== undefined && ts.isVariableDeclaration(declaration) && writtenOut(declaration.initializer, depth + 1);
  }
  /** Whether a list of names is one: strings, and lists of the same. */
  function namesWrittenOut(node, depth = 0) {
    node = unwrap(node);
    if (!node || depth > 6) return false;
    if (ts.isArrayLiteralExpression(node)) return node.elements.every((element) => (ts.isSpreadElement(element) ? namesWrittenOut(element.expression, depth + 1) : ts.isStringLiteralLike(element)));
    if (ts.isConditionalExpression(node)) return namesWrittenOut(node.whenTrue, depth + 1) && namesWrittenOut(node.whenFalse, depth + 1);
    if (!ts.isIdentifier(node)) return false;
    const declaration = declared(node.text, node);
    if (declaration) return ts.isVariableDeclaration(declaration) && (declaration.parent.flags & ts.NodeFlags.Const) !== 0 && namesWrittenOut(declaration.initializer, depth + 1);
    const origin = imported.get(node.text);
    return origin !== undefined && NAMED_LISTS.has(origin.name) && homeOf(origin) === "server/child-env.ts";
  }

  // ── Functions that are handed an environment (HANDED) ──
  /** The entry the expression is the environment of, inside its function. */
  function handedHere(node) {
    node = unwrap(node);
    let made = false;
    if (node && ts.isCallExpression(node)) {
      made = true;
      node = unwrap(node.expression);
    }
    const key = node && ts.isPropertyAccessExpression(node) ? node.name.text : undefined;
    const name = key === undefined ? node : unwrap(node.expression);
    if (!name || !ts.isIdentifier(name)) return undefined;
    const parameter = declared(name.text, name);
    if (!parameter || !ts.isParameter(parameter)) return undefined;
    const fn = parameter.parent;
    const own = named(fn.name) ?? (ts.isVariableDeclaration(fn.parent) ? named(fn.parent.name) : undefined);
    return HANDED.find((entry) => entry.file === file && entry.name === own && fn.parameters.indexOf(parameter) === entry.at && entry.key === key && (entry.made === true) === made);
  }
  /** The entry a call is of. */
  function handedBy(call) {
    const callee = unwrap(call.expression);
    if (ts.isIdentifier(callee)) {
      const origin = imported.get(callee.text);
      const here = origin ? undefined : declared(callee.text, callee);
      if (!origin && !(here && ts.isFunctionDeclaration(here))) return undefined;
      return HANDED.find((entry) => entry.name === (origin?.name ?? callee.text) && entry.file === homeOf(origin));
    }
    if (!ts.isPropertyAccessExpression(callee)) return undefined;
    const receiver = callee.expression.getText(source);
    return HANDED.find((entry) => entry.name === callee.name.text && (entry.on ? entry.on.test(receiver) : files.get(receiver) === entry.file));
  }
  /** What is wrong with what a call hands on, or null. */
  function uncleanHanded(call, entry) {
    const given = call.arguments[entry.at];
    // Its own argument, handed on whole by a function of the same name.
    const whole = given && ts.isIdentifier(unwrap(given)) ? declared(unwrap(given).text, given) : undefined;
    if (whole && ts.isParameter(whole) && file === entry.file && named(whole.parent.name) === entry.name && whole.parent.parameters.indexOf(whole) === entry.at) return null;
    const values = !given ? [] : entry.key ? property(given, entry.key) : [given];
    if (!values.length) return entry.optional && (!given || writtenOut(given)) ? null : `${entry.name}() is handed an environment that is not seen here`;
    for (const value of values) {
      const maker = entry.made ? (isFunction(unwrap(value)) ? unwrap(value) : ts.isIdentifier(unwrap(value)) ? functionOf(declared(unwrap(value).text, value)) : undefined) : undefined;
      if (entry.made && !maker) return `${entry.name}() is handed what makes the environment, and that is not seen here`;
      const all = maker ? returned(maker) : [value];
      if (!all.length) return `${entry.name}() is handed what makes the environment, and that returns none`;
      for (const one of all) {
        const problem = entry.optional && handedHere(one)?.optional ? null : unclean(one);
        if (problem) return `${entry.name}() is handed an environment, and ${problem}`;
      }
    }
    return null;
  }

  /** The expressions a property of an object expression can have. */
  function property(node, name, depth = 0) {
    node = unwrap(node);
    if (!node || depth > 6) return [];
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.flatMap((part) => {
        if (ts.isPropertyAssignment(part) && named(part.name) === name) return [part.initializer];
        if (ts.isShorthandPropertyAssignment(part) && part.name.text === name) return [part.name];
        if (ts.isMethodDeclaration(part) && named(part.name) === name) return [part];
        return ts.isSpreadAssignment(part) ? property(part.expression, name, depth + 1) : [];
      });
    }
    if (ts.isConditionalExpression(node)) return [...property(node.whenTrue, name, depth + 1), ...property(node.whenFalse, name, depth + 1)];
    if (ts.isIdentifier(node)) {
      const declaration = declared(node.text, node);
      if (declaration && ts.isParameter(declaration)) {
        // What its callers give: none at all if one of them is not followed.
        const given = givenTo(declaration).map((value) => property(value, name, depth + 1));
        return given.every((values) => values.length) ? given.flat() : [];
      }
      return declaration && ts.isVariableDeclaration(declaration) && declaration.initializer ? property(declaration.initializer, name, depth + 1) : [];
    }
    if (ts.isCallExpression(node)) {
      // A sandbox gives back the environment it was opened with.
      const entry = handedBy(node);
      if (entry?.on && entry.key === name) return property(node.arguments[entry.at], name, depth + 1);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const fn = functionOf(declared(node.expression.text, node));
      return fn ? returned(fn).flatMap((value) => property(value, name, depth + 1)) : [];
    }
    return [];
  }

  /** Why the expression is not an environment from an approved function, or
   * null when it is. */
  function unclean(node, seen = new Set()) {
    node = unwrap(node);
    if (!node) return "there is no environment";
    if (seen.has(node)) return null;
    seen = new Set([...seen, node]);
    if (isProcessEnv(node)) return "it is all of process.env";
    const handed = handedHere(node);
    if (handed) return handed.optional ? "it can be left out by a caller, and Node then gives all of process.env" : null;
    if (node.kind === ts.SyntaxKind.UndefinedKeyword || (ts.isIdentifier(node) && node.text === "undefined")) return "it can be left out, and Node then gives all of process.env";
    if (isEither(node)) return (handedHere(node.left) ? null : unclean(node.left, seen)) ?? unclean(node.right, seen);
    if (ts.isConditionalExpression(node)) return unclean(node.whenTrue, seen) ?? unclean(node.whenFalse, seen);
    if (ts.isObjectLiteralExpression(node)) {
      for (const part of node.properties) if (ts.isSpreadAssignment(part)) {
        const problem = unclean(part.expression, seen);
        if (problem) return problem;
      }
      return null;
    }
    if (ts.isCallExpression(node)) {
      const verdict = approved(node);
      if (verdict !== undefined) return verdict;
      const fn = ts.isIdentifier(node.expression) ? functionOf(declared(node.expression.text, node)) : undefined;
      if (!fn && holdsAll(node)) return `it is a copy of process.env (${node.expression.getText(source)})`;
      if (!fn) return `it is built by ${node.expression.getText(source)}(), which is no approved function`;
      for (const value of returned(fn)) {
        const problem = unclean(value, seen);
        if (problem) return problem;
      }
      return null;
    }
    if (ts.isPropertyAccessExpression(node)) {
      const values = property(node.expression, node.name.text);
      if (!values.length) return `it comes from elsewhere (${node.getText(source)})`;
      for (const value of values) {
        const problem = unclean(value, seen);
        if (problem) return problem;
      }
      return null;
    }
    if (ts.isIdentifier(node)) {
      const declaration = declared(node.text, node);
      if (!declaration) return `it comes from elsewhere (${node.text})`;
      if (ts.isBindingElement(declaration)) return holdsAll(node) ? "it is a copy of process.env" : `it comes from elsewhere (${node.text})`;
      if (ts.isParameter(declaration)) return uncleanParameter(declaration, seen);
      if (!ts.isVariableDeclaration(declaration) || !declaration.initializer) return `it comes from elsewhere (${node.text})`;
      return unclean(declaration.initializer, seen) ?? uncleanChanges(declaration, seen);
    }
    return `it is not followed (${node.getText(source).slice(0, 60)})`;
  }
  /** What each call in this file gives a parameter, undefined where it is left
   * out; nothing for a function other files can call. */
  function givenTo(parameter) {
    const fn = parameter.parent;
    const own = ts.isFunctionDeclaration(fn) ? fn : ts.isVariableDeclaration(fn.parent) ? fn.parent : undefined;
    const statement = own && (ts.isFunctionDeclaration(own) ? own : own.parent.parent);
    if (!own || statement?.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) return [];
    const found = [];
    walkTree(source, (node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && declared(node.expression.text, node) === own) found.push(node.arguments[fn.parameters.indexOf(parameter)]);
    });
    return found;
  }
  /** A parameter is what its default and every caller in this file give it;
   * a function other files can call has callers this does not see. */
  function uncleanParameter(parameter, seen) {
    const name = parameter.name.getText(source);
    if (parameter.initializer) {
      const problem = unclean(parameter.initializer, seen);
      if (problem) return `the default of ${name}: ${problem}`;
    }
    const calls = givenTo(parameter);
    if (!calls.length) return `it comes from the caller (${name})`;
    for (const given of calls) {
      if (!given && parameter.initializer) continue;
      const problem = given ? unclean(given, seen) : "it is left out by a caller";
      if (problem) return problem;
    }
    return null;
  }
  /** What is done to a variable after it was made. */
  function uncleanChanges(declaration, seen) {
    const name = declaration.name.text;
    let problem = null;
    walkTree(enclosing(declaration) ?? source, (node) => {
      if (problem) return;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        if (ts.isIdentifier(node.left) && node.left.text === name) problem = unclean(node.right, seen);
        else if (ts.isElementAccessExpression(node.left) && ts.isIdentifier(node.left.expression) && node.left.expression.text === name && !ts.isStringLiteralLike(node.left.argumentExpression)) problem = `${name} is filled in with names worked out as it goes`;
      } else if (ts.isCallExpression(node) && node.expression.getText(source) === "Object.assign" && node.arguments[0]?.getText(source) === name) {
        if (node.arguments.slice(1).some((part) => holdsAll(part))) problem = "all of process.env is copied into it";
      }
    });
    return problem;
  }

  const problemOf = (call, name) => {
    const { arguments: args } = call;
    const shell = name === "exec" || name === "execSync";
    const second = unwrap(args[1]);
    const options = shell ? args[1] : args[2] && !isFunction(unwrap(args[2])) ? args[2] : second && !ts.isArrayLiteralExpression(second) && !isFunction(second) ? args[1] : undefined;
    const envs = options ? property(options, "env") : [];
    if (!envs.length) {
      const spread = options && (!ts.isObjectLiteralExpression(unwrap(options)) || unwrap(options).properties.some((part) => ts.isSpreadAssignment(part) && !ts.isConditionalExpression(unwrap(part.expression))));
      return spread ? "no env is seen: its options come from elsewhere" : "it has no env, so Node gives it all of process.env";
    }
    for (const env of envs) {
      const problem = unclean(env);
      if (problem) return problem;
    }
    return null;
  };

  const placeOf = (node) => {
    for (let up = node.parent; up; up = up.parent) {
      if ((ts.isFunctionDeclaration(up) || ts.isMethodDeclaration(up)) && named(up.name)) return named(up.name);
      if (ts.isConstructorDeclaration(up)) return `new ${up.parent.name?.text ?? "class"}`;
      if ((ts.isVariableDeclaration(up) || ts.isPropertyAssignment(up)) && up.initializer && isFunction(unwrap(up.initializer))) return named(up.name) ?? "?";
    }
    return "(file)";
  };

  /** A start function that leaves the reach of this check: exported, returned,
   * put in an object, or called through one of its own methods. Null for the
   * uses that are followed: a call, another name for it, an argument (which is
   * reported where it is given). */
  const leaves = (node) => {
    let at = node;
    while (at.parent && (ts.isParenthesizedExpression(at.parent) || ts.isAsExpression(at.parent) || ts.isNonNullExpression(at.parent) || ts.isSatisfiesExpression(at.parent) || isEither(at.parent) || (ts.isConditionalExpression(at.parent) && at.parent.condition !== at))) at = at.parent;
    const up = at.parent;
    if (ts.isPropertyAccessExpression(up) && up.expression === at) return `it is called through .${up.name.text}, and what env it gets is not seen here`;
    if (ts.isElementAccessExpression(up) && up.expression === at) return "it is called through a name worked out as it goes";
    if (ts.isReturnStatement(up) || ts.isArrowFunction(up) || ts.isShorthandPropertyAssignment(up) || ts.isArrayLiteralExpression(up) || ts.isSpreadElement(up)) return "the start function is handed on, and what env it is called with is not seen here";
    if (ts.isExportAssignment(up)) return "the start function is exported, and other files start things with it unseen";
    if (ts.isVariableDeclaration(up) && up.initializer === at && up.parent.parent.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) return "the start function is exported, and other files start things with it unseen";
    return null;
  };

  const found = [];
  const add = (node, call, problem) => found.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, in: placeOf(node), call, problem });
  walkTree(source, (node) => {
    if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      const from = node.moduleSpecifier?.text;
      const names = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements.filter((element) => !element.isTypeOnly).map((element) => (element.propertyName ?? element.name).text) : ["*"];
      const out = from === undefined ? names.some((name) => starters.has(name) || namespaces.has(name)) : fromChildProcess(from) && names.some((name) => name === "*" || STARTS.has(name));
      if (out) add(node, "export", "the start function is exported, and other files start things with it unseen");
    }
    const isUse = (ts.isIdentifier(node) && starters.has(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) && !ts.isTypeQueryNode(node.parent) && !ts.isFunctionDeclaration(node.parent) && !ts.isMethodDeclaration(node.parent))
      || (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && namespaces.has(node.expression.text) && STARTS.has(node.name.text));
    if (isUse) {
      const problem = leaves(node);
      if (problem) add(node, node.getText(source), problem);
    }
    if (ts.isIdentifier(node) && imported.has(node.text) && HANDED.some((entry) => !entry.on && entry.name === imported.get(node.text).name && entry.file === homeOf(imported.get(node.text)))) {
      const up = node.parent;
      const called = ts.isCallExpression(up) && up.expression === node;
      if (!called && !ts.isImportSpecifier(up) && !ts.isTypeQueryNode(up) && !ts.isPropertyAccessExpression(up) && !ts.isPropertyAssignment(up)) add(node, node.text, "a function that is handed an environment is given another name, and its calls are not seen");
    }
    if (ts.isCallExpression(node)) {
      const entry = handedBy(node);
      if (entry) add(node, node.expression.getText(source), uncleanHanded(node, entry));
      const callee = unwrap(node.expression);
      if (ts.isIdentifier(callee) && starters.has(callee.text)) add(node, callee.text, problemOf(node, imported.get(callee.text)?.name ?? callee.text));
      else if (ts.isPropertyAccessExpression(callee)) {
        const { name, expression } = callee;
        const direct = ts.isIdentifier(expression) && namespaces.has(expression.text) && STARTS.has(name.text);
        if (direct || MEMBER_STARTS.has(name.text) || starterProps.has(name.text)) add(node, callee.getText(source), problemOf(node, direct ? name.text : ""));
      }
      for (const argument of node.arguments) {
        if (isStarter(argument) && !/(?:^|\.)promisify$/.test(node.expression.getText(source))) add(argument, argument.getText(source), "the start function is handed on, and what env it is called with is not seen here");
      }
    }
  });
  return found;
}

function walk(dir) {
  if (!statSync(dir).isDirectory()) return [dir];
  return readdirSync(dir).sort().flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return ["testing", "__tests__", "__fixtures__", "node_modules"].includes(name) ? [] : walk(path);
    return SOURCE.test(name) && !TEST_FILE.test(name) ? [path] : [];
  });
}

/** The top folders with files that start programs and are not read, tests
 * aside, and of folders read in part those that are not. */
export function notRead(base, read = READ) {
  const out = [];
  for (const name of readdirSync(base).sort()) {
    const path = join(base, name);
    if (/^(?:\.|node_modules$|dist|output$)/.test(name) || !statSync(path).isDirectory() || read.includes(name)) continue;
    const files = walk(path).map((at) => relative(base, at).split(sep).join("/")).filter((at) => !read.some((one) => at === one || at.startsWith(`${one}/`)));
    if (files.some((at) => /child_process|utilityProcess/.test(readFileSync(join(base, at), "utf8")))) out.push(read.some((one) => one.startsWith(`${name}/`)) ? `the rest of ${name}/` : `${name}/`);
  }
  return out;
}

/** Scan these folders and files under `base`. */
export function checkChildEnv({ root: base, folders = READ, exceptions }) {
  const starts = folders.flatMap((folder) => walk(join(base, folder))).flatMap((path) => childStarts(relative(base, path).split(sep).join("/"), readFileSync(path, "utf8")));
  const messages = [];
  const key = (at) => `${at.file}\0${at.in}`;
  const allowed = new Map();
  for (const entry of exceptions) {
    if (!entry.file || !entry.in || !entry.why?.trim() || !(entry.starts > 0)) messages.push(`An exception needs file, in, starts and why: ${JSON.stringify(entry)}`);
    if (allowed.has(key(entry))) messages.push(`Two exceptions for ${entry.in} in ${entry.file}: put them together.`);
    allowed.set(key(entry), entry);
  }
  const problems = new Map();
  for (const start of starts) if (start.problem) problems.set(key(start), [...(problems.get(key(start)) ?? []), start]);
  for (const [at, list] of problems) {
    const spare = allowed.get(at)?.starts ?? 0;
    const expected = allowed.get(at)?.found;
    if (list.length <= spare && (expected === undefined || list.every((start) => start.problem === expected))) continue;
    for (const { file, line, in: place, call, problem } of list) {
      messages.push(`${file}:${line}: ${call} in ${place}: ${problem}. Give it childEnv() from server/child-env.ts, never process.env, which holds the owner's saved keys${spare ? ` (${spare} allowed here, ${list.length} found${expected === undefined ? "" : `, each as "${expected}"`})` : ""}.`);
    }
  }
  for (const [at, entry] of allowed) {
    const count = problems.get(at)?.length ?? 0;
    if (count < entry.starts) messages.push(`Stale exception ${entry.file} ${entry.in}: ${entry.starts} allowed, ${count} found. Lower it in scripts/check-child-env.mjs.`);
  }
  return { ok: messages.length === 0, messages, starts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { ok, messages, starts } = checkChildEnv({ root, exceptions: EXCEPTIONS });
  if (!ok) {
    for (const message of messages) console.error(message);
    process.exit(1);
  }
  const bad = starts.filter((start) => start.problem).length;
  console.log(`No unlisted start with this server's own environment in ${READ.join(", ")} (${starts.length} starts and hand-overs: ${starts.length - bad} followed to an allow-list, ${bad} exceptions with a reason).`);
  console.log(`Not read, though programs are started there: ${notRead(root).join(", ")}.`);
}
