// @ts-check
"use strict";

const { double } = require("./leaf");

/**
 * Runs the pipeline once.
 * @param {number} x the input
 * @returns {number} the result
 */
function run(x) {
  return double(x) + 1;
}

module.exports = { run };
