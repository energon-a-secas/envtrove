import { expect, it } from "vitest";
import { compareNames } from "../web/src/compare";

it("distinguishes absent names, empty values, exact matches and different values without returning values", () => {
  const left = new Map([["A", ""], ["C", "case-sensitive"], ["D", "private"], ["E", ""]]);
  const right = new Map([["B", ""], ["C", "Case-sensitive"], ["D", "private"], ["E", ""]]);
  expect(compareNames(left, right)).toEqual([
    { name: "A", status: "left" }, { name: "B", status: "right" }, { name: "C", status: "different" },
    { name: "D", status: "equal" }, { name: "E", status: "equal" },
  ]);
  expect(compareNames(new Map(), new Map())).toEqual([]);
});
