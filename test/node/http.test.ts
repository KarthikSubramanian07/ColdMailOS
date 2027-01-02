import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { request } from "../../src/http";

let server: Server;
afterEach(() => {
  server.closeAllConnections();
  server.close();
});

describe("request", () => {
  it("gives up on a site that starts answering and then stalls", async () => {
    server = createServer((_req, res) => void res.write("<p>half a page"));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const res = await request(undefined, url, {}, 100);
    await expect(res.text()).rejects.toThrow(/timeout/i);
  });
});
