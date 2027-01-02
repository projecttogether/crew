import { describe, expect, it } from "vitest";
import { z } from "zod";
import { oneOfParam, pageParam, textParam, uuidParam } from "./search-params";

describe("search params", () => {
  it("accepts the same ids as the API", () => {
    for (const value of [
      "11111111-1111-4111-8111-111111111111",
      "01890A5D-AC96-774B-BCCE-B302099A8057",
      "00000000-0000-0000-0000-000000000000",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
      "11111111-1111-4111-1111-111111111111",
      "11111111-1111-9111-8111-111111111111",
      "11111111-1111-4111-8111-11111111111",
      " 11111111-1111-4111-8111-111111111111",
      "new",
      "",
      5,
      null,
    ]) {
      expect(uuidParam(value) !== undefined, String(value)).toBe(z.uuid().safeParse(value).success);
    }
  });

  it("drops values that do not fit", () => {
    expect(oneOfParam(["settings", "test"], "test")).toBe("test");
    expect(oneOfParam(["settings", "test"], "other")).toBeUndefined();
    expect(oneOfParam(["settings", "test"], undefined)).toBeUndefined();
    expect(textParam("/agents")).toBe("/agents");
    expect(textParam(5)).toBeUndefined();
  });

  it("reads page numbers as numbers or text", () => {
    expect(pageParam(3)).toBe(3);
    expect(pageParam("3")).toBe(3);
    for (const value of [0, -1, 1.5, 100_001, "x", "", null, undefined]) {
      expect(pageParam(value)).toBeUndefined();
    }
  });
});
