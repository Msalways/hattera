/** The port `hattera` uses when none is named. */
export const DEFAULT_PORT = 8799;

/** The command that signs a browser in to the server on this port, as the
 * CLI, the server and the web page all print it. It names the port when the
 * bare command would look for the server on another one. */
export function browserSignInCommand(port: number = DEFAULT_PORT): string {
  return `hattera open${port === DEFAULT_PORT ? "" : ` --port ${port}`}`;
}
