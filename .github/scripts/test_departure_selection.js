#!/usr/bin/env node

"use strict";

const assert = require("node:assert/strict");
const { latestAvailableDeparture, latestDeparture } = require("../../departure-selection.js");

const now = Date.parse("2026-12-14T12:00:00Z");
const events = [
  { hex: "abc123", time: now - 60_000, movement: "RECENTLY DEPARTED" },
  { hex: "def456", time: now - 30_000, movement: "RECENTLY ARRIVED" },
  { hex: "789abc", time: now - 10_000, movement: "RECENTLY DEPARTED" }
];

assert.equal(latestDeparture(events, now).hex, "789abc");
assert.equal(latestAvailableDeparture(events, ["ABC123", "789abc"], now).hex, "789abc");
assert.equal(
  latestAvailableDeparture(events, ["abc123"], now),
  null,
  "do not fall back to an older departure when the newest aircraft is absent from the snapshot"
);
assert.equal(latestDeparture([{ hex: "abc123", time: now, movement: "RECENTLY ARRIVED" }], now), null);
assert.equal(latestDeparture([], now), null);
