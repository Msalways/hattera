/** End the reader thread of a shell that has exited. False when this pty has
 * none (macOS and Linux). */
export function releaseExitedPty(pty: unknown): boolean;
