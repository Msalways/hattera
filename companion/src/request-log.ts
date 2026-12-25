import type { IncomingMessage } from "node:http";

import { describeFailure } from "../../shared/request-listener.mjs";

/** Where a failure inside one device's or the control page's request goes: a
 * line on stderr, as the listeners' own errors do (index.ts). */
export const logFailedRequest = (error: unknown, req?: IncomingMessage): void => {
  console.warn(`companion: a request failed: ${describeFailure(error, req)}`);
};
