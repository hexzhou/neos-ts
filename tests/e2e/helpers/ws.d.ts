// The live relay uses this subset of the ws package bundled with Playwright.
declare module "ws" {
  import type { ClientRequest, IncomingMessage } from "node:http";
  export default class WebSocket {
    static readonly OPEN: number;
    readonly readyState: number;
    constructor(
      url: string,
      options: { origin: string; handshakeTimeout: number },
    );
    send(data: string | Buffer): void;
    close(): void;
    on(event: "open" | "close" | "error", handler: () => void): void;
    on(event: "message", handler: (data: Buffer) => void): void;
    on(
      event: "unexpected-response",
      handler: (request: ClientRequest, response: IncomingMessage) => void,
    ): void;
  }
}
