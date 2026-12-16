import { describe, expect, it } from "vitest";
import { checkCompiler } from "./index.ts";

describe("@levia/compiler smoke test", () => {
  it("should expose compiler version", () => {
    expect(checkCompiler()).toContain("Levia compiler ready");
  });
});
