import test from "node:test";
import assert from "node:assert/strict";
import { buildPaginationHtml, resultPage } from "../scripts/browser-view.js";

test("pagination can render without ApplicationV2 and never selects audit rows for players", () => {
  const browserState = Object.freeze({
    linkAuditActive: true, page: 5, results: Array(102), linkResults: Array(550)
  });
  const player = { browserState, canManageCompendiums: false };
  const page = resultPage(player);
  assert.equal(page.rows, browserState.results);
  assert.equal(page.page, 2);
  assert.match(buildPaginationHtml(player, page), /101–102 of 102/);
  const gm = resultPage({ browserState, canManageCompendiums: true });
  assert.equal(gm.rows, browserState.linkResults);
  assert.equal(gm.page, 5);
});
