const test = require("node:test");

test("verifies the actual rebuilt public package against the exact reviewed inventory", () => {
  require("../scripts/verify-public-package.cjs").main([]);
});
