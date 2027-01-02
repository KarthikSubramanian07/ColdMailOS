import { afterEach, expect, it, vi } from "vitest";
import { checkRobots } from "../src/extract/robots";
import { fakeWorld } from "./fakeWorld";

afterEach(() => vi.unstubAllGlobals());

it("forgets a failed robots.txt check within minutes, a real answer after a day", async () => {
  const w = fakeWorld();
  await checkRobots(w.env, "https://up.edu/p");
  vi.stubGlobal("fetch", async () => {
    throw new Error("network");
  });
  expect((await checkRobots(w.env, "https://down.edu/p")).allowed).toBe(false);
  expect(w.ttl.get("robots:https://up.edu")).toBe(86_400);
  expect(w.ttl.get("robots:https://down.edu")).toBe(600);
});
