// @ts-check
"use strict";

const { double } = require("./leaf");
const { triple } = require("./utils");
const nodePath = require("node:path");

/**
 * Runs once.
 * @param {number} x the input
 * @returns {number} the result
 */
function run(x) {
  if (nodePath.join("a", "b") !== "a/b") throw new Error("node:path is not imported");
  return double(x) + triple(x) - 5;
}

module.exports = { run };
