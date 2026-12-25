// No child process under server/ starts with this server's own environment.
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
//   - whether the names given in `pass`, or a single `process.env.NAME` put in
//     `set`, are harmless. Those are written out where a reviewer reads them;
//     child-env.test.ts refuses known credential names in the shared lists.
//   - an environment changed after it was built by a function it was given to,
//     or a copy of process.env that reaches `set` through another file.
//   - code inside strings, and what a child itself starts.
//   - worker threads, and programs started outside server/ (electron/,
//     companion/, scripts/).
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
 * under server/ each must be imported from (or be declared in). */
const APPROVED = new Map([
  ["childEnv", "child-env.ts"],
  ["terminalEnv", "terminal/env.ts"],
  ["browserRuntimeEnv", "browser-runtime.ts"],
  ["embedderEnv", "knowledge/embedder/client.ts"],
]);
/** Approved when what they are given is: the position of that argument. */
const ADDS_TO = new Map([["identityEnv", { file: "workspaces/git.ts", base: 1 }]]);

const ENGINE = "an engine, or a probe of one: it needs its own provider's key, and its driver takes the others out";
const CALLER = "the environment is the caller's";
const ITSELF = "Hattera starting itself: the new process is the server, and needs what the server has";

/** `starts`: how many starts in that function are excepted. "open defect" in
 * a reason: it should not stay. */
export const EXCEPTIONS = [
  { file: "server/claude-update.ts", in: "run", starts: 1, why: ENGINE },
  { file: "server/claude-update.ts", in: "updateClaudeCli", starts: 2, why: ENGINE },
  { file: "server/cli-setup.ts", in: "runSetupCli", starts: 1, why: ENGINE },
  { file: "server/engine-copies.ts", in: "probeCopyVersions", starts: 1, why: ENGINE },
  { file: "server/runtime.ts", in: "testCliBinary", starts: 1, why: ENGINE },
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
  { file: "server/mcp-gate.ts", in: "(file)", starts: 1, why: "open defect: a configured MCP server that an engine starts through this; it gets what the engine was given, so it waits for the engines' own allow-list" },
  { file: "server/drivers/pi-mcp-extension.ts", in: "new StdioMcp", starts: 1, why: "open defect: a configured MCP server that an engine starts through this; it gets what the engine was given, so it waits for the engines' own allow-list" },
  { file: "server/checkpoints.ts", in: "gitAvailable", starts: 1, why: "open defect: git, moved in the next commit" },
  { file: "server/checkpoints.ts", in: "runGit", starts: 1, why: "open defect: git, moved in the next commit" },
  { file: "server/checkpoints.ts", in: "runGitBytes", starts: 1, why: "open defect: git, moved in the next commit" },
  { file: "server/working-files.ts", in: "gitListing", starts: 1, why: "open defect: git, moved in the next commit" },
  { file: "server/workspaces/git.ts", in: "run", starts: 1, why: "open defect: git, moved in the next commit" },
  { file: "server/workspaces/git.ts", in: "cloneShared", starts: 1, why: "open defect: git, moved in the next commit" },
  { file: "server/workspaces/git.ts", in: "runGitBytes", starts: 1, why: "open defect: git, moved in the next commit" },
  { file: "server/drivers/acp/opencode-go.ts", in: "runGit", starts: 1, why: "open defect: git, moved in the next commit" },
  { file: "server/procs.ts", in: "spawnCli", starts: 1, why: `${CALLER}: typed as required, and each caller is a start of its own here` },
  { file: "server/procs.ts", in: "execCli", starts: 1, why: `${CALLER}: typed as required, and each caller is a start of its own here` },
  { file: "server/mcp-bridge.ts", in: "runLivenessProbe", starts: 1, why: `${CALLER}: vps-container-mcp.ts and local-computer-proxy.ts, both childEnv; childEnv when left out` },
  { file: "server/mcp-bridge.ts", in: "runMcpBridge", starts: 1, why: `${CALLER}: vps-container-mcp.ts and local-computer-proxy.ts, both childEnv; childEnv when left out` },
  { file: "server/workspaces/checks.ts", in: "runOne", starts: 1, why: `${CALLER}: a project's command, with childEnv and the commit identity from routing/spine.ts and owner-setup.ts, or the sandbox's made from it` },
  { file: "server/workspaces/sandbox.ts", in: "open", starts: 1, why: `${CALLER}: the sandbox's, made from the childEnv routing/spine.ts gives a project's command` },
  { file: "server/workspaces/readable-places.ts", in: "toolchain", starts: 1, why: `${CALLER}: the login shell asked for its PATH, with the childEnv a sandbox is opened with` },
  { file: "server/workspaces/apple-tools.ts", in: "askWith", starts: 1, why: `${CALLER}: Apple's tool finder, with the same` },
  { file: "server/runtime.ts", in: "spawn", starts: 1, why: `${CALLER}: the Terminal tab's shell, from terminalShell (terminal/env.ts), the list childEnv is built on` },
  { file: "server/terminal/sessions.ts", in: "open", starts: 1, why: `${CALLER}: the same shell, on its way to runtime.ts` },
  { file: "server/knowledge/embedder/client.ts", in: "start", starts: 1, why: "no start of its own: forkEmbedder, above it, with embedderEnv" },
  { file: "server/private-network.ts", in: "start", starts: 1, why: "its own exact list, HELPER_ENV: the tailnet helper dials out, so it has the proxy and certificate names childEnv leaves out" },
  { file: "server/browser-engine.ts", in: "run", starts: 1, why: "its own exact list, HOST_ENV, from browserRuntimeEnv in runtime.ts and browser-live.ts, less the names that would launch a browser" },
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
const isProcessEnv = (node) => ts.isPropertyAccessExpression(node) && node.name.text === "env" && ts.isIdentifier(node.expression) && node.expression.text === "process";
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
      if (namedBindings && ts.isNamespaceImport(namedBindings)) {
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
          if (up?.initializer) found = holdsAll(up.initializer, depth + 1);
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
    if (!ts.isIdentifier(call.expression)) return undefined;
    const origin = imported.get(call.expression.text);
    const name = origin?.name ?? call.expression.text;
    const isFrom = (expected) => (origin ? posix.join(posix.dirname(file), origin.from) : file) === `server/${expected}`;
    if (APPROVED.has(name) && isFrom(APPROVED.get(name))) {
      const given = name === "childEnv" && call.arguments[0] ? property(call.arguments[0], "set") : name === "childEnv" || name === "terminalEnv" ? [] : [...call.arguments];
      return given.some((part) => holdsAll(part)) ? `${name}() is given all of process.env to set` : null;
    }
    const adds = ADDS_TO.get(name);
    if (!adds || !isFrom(adds.file)) return undefined;
    const base = call.arguments[adds.base];
    return base ? unclean(base) : `${name}() is called without the environment it adds to`;
  }
  /** The expressions a property of an object expression can have. */
  function property(node, name, depth = 0) {
    node = unwrap(node);
    if (!node || depth > 6) return [];
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.flatMap((part) => {
        if (ts.isPropertyAssignment(part) && named(part.name) === name) return [part.initializer];
        if (ts.isShorthandPropertyAssignment(part) && part.name.text === name) return [part.name];
        return ts.isSpreadAssignment(part) ? property(part.expression, name, depth + 1) : [];
      });
    }
    if (ts.isConditionalExpression(node)) return [...property(node.whenTrue, name, depth + 1), ...property(node.whenFalse, name, depth + 1)];
    if (ts.isIdentifier(node)) {
      const declaration = declared(node.text, node);
      return declaration && ts.isVariableDeclaration(declaration) && declaration.initializer ? property(declaration.initializer, name, depth + 1) : [];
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
    if (node.kind === ts.SyntaxKind.UndefinedKeyword || (ts.isIdentifier(node) && node.text === "undefined")) return "it can be left out, and Node then gives all of process.env";
    if (isEither(node)) return unclean(node.left, seen) ?? unclean(node.right, seen);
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
  /** A parameter is what its default and every caller in this file give it;
   * a function other files can call has callers this does not see. */
  function uncleanParameter(parameter, seen) {
    const name = parameter.name.getText(source);
    if (parameter.initializer) {
      const problem = unclean(parameter.initializer, seen);
      if (problem) return `the default of ${name}: ${problem}`;
    }
    const fn = parameter.parent;
    const own = ts.isFunctionDeclaration(fn) ? fn : ts.isVariableDeclaration(fn.parent) ? fn.parent : undefined;
    const statement = own && (ts.isFunctionDeclaration(own) ? own : own.parent.parent);
    const exported = statement?.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    const calls = [];
    if (own && !exported) walkTree(source, (node) => { if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && declared(node.expression.text, node) === own) calls.push(node); });
    if (!calls.length) return `it comes from the caller (${name})`;
    for (const call of calls) {
      const given = call.arguments[fn.parameters.indexOf(parameter)];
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

  const found = [];
  const add = (node, call, problem) => found.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, in: placeOf(node), call, problem });
  walkTree(source, (node) => {
    if (ts.isCallExpression(node)) {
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
  return readdirSync(dir).sort().flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return ["testing", "__tests__", "__fixtures__", "node_modules"].includes(name) ? [] : walk(path);
    return SOURCE.test(name) && !TEST_FILE.test(name) ? [path] : [];
  });
}

/** Scan `folder` under `base`. */
export function checkChildEnv({ root: base, folder = "server", exceptions }) {
  const starts = walk(join(base, folder)).flatMap((path) => childStarts(relative(base, path).split(sep).join("/"), readFileSync(path, "utf8")));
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
    if (list.length <= spare) continue;
    for (const { file, line, in: place, call, problem } of list) {
      messages.push(`${file}:${line}: ${call} in ${place}: ${problem}. Give it childEnv() from server/child-env.ts, never process.env, which holds the owner's saved keys${spare ? ` (${spare} allowed here, ${list.length} found)` : ""}.`);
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
  console.log(`No unlisted start with this server's own environment under server/ (${starts.length} starts: ${starts.filter((start) => !start.problem).length} followed to an allow-list, ${starts.filter((start) => start.problem).length} exceptions with a reason).`);
}
