import { describe, expect, it } from "vitest";
import { ValidationError } from "./errors";
import { isLibraryPattern, resolveLibraries } from "./libraryPattern";

const INDEXED = ["Vue", "react", "@tanstack/query", "@tanstack/router", "react-native"];

const resolve = (library: string | undefined, indexed = INDEXED) =>
  resolveLibraries(library, indexed, "SearchTool");

describe("resolveLibraries", () => {
  it("resolves an omitted library to every library in name order", () => {
    expect(resolve(undefined)).toEqual([
      "@tanstack/query",
      "@tanstack/router",
      "react",
      "react-native",
      "Vue",
    ]);
  });

  it("resolves a name in any casing and padding to the stored name", () => {
    expect(resolve("  VUE ")).toEqual(["Vue"]);
  });

  it("resolves a comma-separated list in the order given, without repeats", () => {
    expect(resolve("vue, react,VUE")).toEqual(["Vue", "react"]);
  });

  it("resolves a prefix glob to the names that start with the prefix", () => {
    expect(resolve("@tanstack/*")).toEqual(["@tanstack/query", "@tanstack/router"]);
    expect(resolve("REACT*")).toEqual(["react", "react-native"]);
  });

  it("resolves a lone star to every library", () => {
    expect(resolve("*")).toEqual(resolve(undefined));
  });

  it("mixes names and globs in one list", () => {
    expect(resolve("vue,@tanstack/*,react")).toEqual([
      "Vue",
      "@tanstack/query",
      "@tanstack/router",
      "react",
    ]);
  });

  it("finds a library whose own name has a comma or ends in a star by its whole name", () => {
    expect(resolve("odd,name", [...INDEXED, "odd,name"])).toEqual(["odd,name"]);
    expect(resolve("odd*", [...INDEXED, "odd*", "oddity"])).toEqual(["odd*"]);
  });

  it("names the pattern that matches no library", () => {
    expect(() => resolve("@nuxt/*")).toThrow("No indexed library matches '@nuxt/*'.");
    expect(() => resolve("vue,angular")).toThrow("No indexed library matches 'angular'.");
  });

  it("rejects a list with no names", () => {
    expect(() => resolve(" , ")).toThrow(ValidationError);
  });

  it("rejects an empty index", () => {
    expect(() => resolve(undefined, [])).toThrow("No libraries are indexed.");
  });
});

describe("isLibraryPattern", () => {
  it("tells a plain name from a list, a glob and an omitted library", () => {
    expect(isLibraryPattern("react")).toBe(false);
    expect(isLibraryPattern("react,vue")).toBe(true);
    expect(isLibraryPattern("react*")).toBe(true);
    expect(isLibraryPattern(undefined)).toBe(true);
  });
});
