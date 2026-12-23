import { expect, test } from "vitest";
import { isProgram } from "../src/cli.js";

test("the command runs under the name npm installs it by", () => {
  for (const path of ["/x/node_modules/.bin/abcts", "/x/dist/cli.js", "/x/dist/cli.cjs", "C:\\x\\cli.js"])
    expect(isProgram(path), path).toBe(true);
  for (const path of [undefined, "/x/abcts/vitest.mjs", "/x/not-cli.js"])
    expect(isProgram(path), String(path)).toBe(false);
});
