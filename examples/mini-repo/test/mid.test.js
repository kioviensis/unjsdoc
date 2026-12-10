// @ts-check
"use strict";

const assert = require("node:assert");
const { run } = require("../lib/mid");

assert.equal(run(2), 5);
