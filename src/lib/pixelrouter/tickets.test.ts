import assert from "node:assert/strict";
import test from "node:test";
import { issueTicket, ticketModel } from "./tickets";

test("a retry is bound to the original credential even with a separate signing secret", () => {
  const scope = {
    user: "admin",
    prompt: "lake",
    ratio: "16:9",
    apiKey: "pr_live_fixture",
    secret: "fixture",
  };
  const ticket = issueTicket(scope, "original/model");
  assert.equal(ticketModel(scope, ticket), "original/model");
  assert.ok(!ticket.includes(scope.apiKey));
  for (const change of [
    { apiKey: "pr_live_replacement" },
    { secret: "rotated" },
    { user: "another" },
    { prompt: "ocean" },
    { ratio: "1:1" },
  ]) {
    assert.equal(ticketModel({ ...scope, ...change }, ticket), undefined);
  }
  assert.equal(
    ticketModel(scope, ticket.replace("original", "other")),
    undefined,
  );
  assert.notEqual(issueTicket(scope, "original/model"), ticket);
});
