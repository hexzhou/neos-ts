import type { WebSocketStream } from "../../../src/infra/stream";

interface FixtureTransport {
  isClosed: () => boolean;
  close: () => void;
  cancelled?: boolean;
  ws: {
    readyState: number;
    send: (bytes: Uint8Array) => void;
    url?: string;
    onmessage?: (event: MessageEvent) => void;
  };
}

/** The packet dispatcher uses this in-memory transport without creating a WebSocket. */
export function makeTestTransport(fixture: FixtureTransport): WebSocketStream {
  return fixture as unknown as WebSocketStream;
}
