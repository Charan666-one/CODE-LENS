import { describe, expect, it } from "vitest";
import { startingFiles } from "./overview";

describe("startingFiles", () => {
  it("keeps files in order and drops entry points", () => {
    expect(
      startingFiles([
        "function:examples.aliases.alias",
        "file:src/click/core.py",
        "route:backend/main.py:GET /",
        "file:src/click/utils.py",
      ]),
    ).toEqual(["src/click/core.py", "src/click/utils.py"]);
  });

  it("stops at six", () => {
    const many = Array.from({ length: 9 }, (_, i) => `file:f${i}.py`);
    expect(startingFiles(many)).toHaveLength(6);
  });

  it("is empty when the path has no files", () => {
    expect(startingFiles(["function:main"])).toEqual([]);
  });
});
