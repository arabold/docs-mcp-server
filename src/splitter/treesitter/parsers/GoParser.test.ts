/**
 * Tests for GoParser - Go source code parsing and boundary extraction
 */

import { beforeEach, describe, expect, it } from "vitest";
import { GoParser } from "./GoParser";
import type { CodeBoundary } from "./types";

describe("GoParser", () => {
  let parser: GoParser;

  beforeEach(() => {
    parser = new GoParser(30000);
  });

  /** The boundaries the parser finds in `code`. */
  const boundariesOf = (code: string) =>
    parser.extractBoundaries(parser.parse(code).tree, code);

  /** The names of the boundaries the parser finds in `code`, in source order. */
  const namesOf = (code: string) => boundariesOf(code).map((b) => b.name);

  /** The source lines a boundary spans. */
  const textOf = (code: string, b: { startLine: number; endLine: number }) =>
    code
      .split("\n")
      .slice(b.startLine - 1, b.endLine)
      .join("\n");

  /** The text of the boundary called `name`. */
  const boundaryText = (code: string, name: string) => {
    const boundary = boundariesOf(code).find((b) => b.name === name);
    expect(boundary, `boundary ${name}`).toBeDefined();
    return boundary ? textOf(code, boundary) : "";
  };

  it("describes the files it handles", () => {
    expect(parser.name).toBe("go");
    expect(parser.fileExtensions).toEqual([".go"]);
    expect(parser.mimeTypes).toEqual(["text/x-go"]);
  });

  it("parses Go and flags syntax errors", () => {
    const cases: Array<[label: string, code: string, hasErrors: boolean]> = [
      ["valid code", "package a\n\nfunc run() {}\n", false],
      ["syntax error", "package a\n\nfunc run( {\n}\n", true],
      ["empty", "", false],
    ];

    for (const [label, code, hasErrors] of cases) {
      const result = parser.parse(code);
      expect.soft(result.hasErrors, `${label}: hasErrors`).toBe(hasErrors);
      expect.soft(result.errorNodes.length > 0, `${label}: error nodes`).toBe(hasErrors);
    }
  });

  it("extracts each kind of declaration with its type and classification", () => {
    const cases: Array<
      [
        label: string,
        code: string,
        expected: Array<Pick<CodeBoundary, "name" | "type" | "boundaryType">>,
      ]
    > = [
      [
        "function",
        "func Add(a, b int) int {\n\treturn a + b\n}\n",
        [{ name: "Add", type: "function", boundaryType: "content" }],
      ],
      [
        "method",
        "func (c *Counter) Inc() {\n\tc.n++\n}\n",
        [{ name: "Counter.Inc", type: "function", boundaryType: "content" }],
      ],
      [
        "struct",
        "type Server struct {\n\tAddr string\n}\n",
        [{ name: "Server", type: "class", boundaryType: "content" }],
      ],
      [
        "interface",
        "type Reader interface {\n\tRead(p []byte) (int, error)\n}\n",
        [{ name: "Reader", type: "interface", boundaryType: "content" }],
      ],
      [
        "type definition and alias",
        "type ID int\n\ntype Name = string\n",
        [
          { name: "ID", type: "other", boundaryType: "content" },
          { name: "Name", type: "other", boundaryType: "content" },
        ],
      ],
      [
        "generic struct and function",
        "type Stack[T any] struct {\n\titems []T\n}\n\nfunc Map[T, U any](in []T, f func(T) U) []U {\n\treturn nil\n}\n",
        [
          { name: "Stack", type: "class", boundaryType: "content" },
          { name: "Map", type: "function", boundaryType: "content" },
        ],
      ],
      [
        "grouped type block",
        "type (\n\tA int\n\tB = string\n)\n",
        [{ name: "A, B", type: "other", boundaryType: "content" }],
      ],
      [
        "grouped const block",
        "const (\n\tRed = iota\n\tGreen\n)\n",
        [{ name: "Red, Green", type: "other", boundaryType: "content" }],
      ],
      [
        "grouped var block",
        'var (\n\tdebug bool\n\tname  = "x"\n)\n',
        [{ name: "debug, name", type: "other", boundaryType: "content" }],
      ],
      [
        "single const and var",
        'const Limit = 10\n\nvar ErrNotFound = errors.New("not found")\n',
        [
          { name: "Limit", type: "other", boundaryType: "content" },
          { name: "ErrNotFound", type: "other", boundaryType: "content" },
        ],
      ],
    ];

    for (const [label, code, expected] of cases) {
      const found = boundariesOf(`package a\n\n${code}`).map(
        ({ name, type, boundaryType }) => ({ name, type, boundaryType }),
      );
      expect.soft(found, label).toEqual(expected);
    }
  });

  it("emits declarations in source order", () => {
    const code = `package a

const Version = "1"

type T struct{}

func (t T) M() {}

func F() {}
`;

    expect(namesOf(code)).toEqual(["Version", "T", "T.M", "F"]);
  });

  it("names a method after its receiver type", () => {
    const cases: Array<[label: string, receiver: string, expected: string]> = [
      ["pointer receiver", "(s *Server)", "Server.Start"],
      ["value receiver", "(s Server)", "Server.Start"],
      ["unnamed receiver", "(Server)", "Server.Start"],
      ["blank receiver name", "(_ *Server)", "Server.Start"],
      ["generic pointer receiver", "(s *Server[T])", "Server.Start"],
      ["generic value receiver", "(s Server[K, V])", "Server.Start"],
      ["parenthesized receiver type", "(s (*Server))", "Server.Start"],
    ];

    for (const [label, receiver, expected] of cases) {
      const code = `package a\n\nfunc ${receiver} Start() {}\n`;
      expect.soft(namesOf(code), label).toEqual([expected]);
    }
  });

  it("falls back to the method name when the receiver type is not a named type", () => {
    expect(namesOf("package a\n\nfunc (s []int) Len() int { return len(s) }\n")).toEqual([
      "Len",
    ]);
  });

  it("lists the first names of a grouped declaration and cuts a long list short", () => {
    const code = `package a

const (
  A = iota
  B
  C
  D
  E
)

var x, y int
`;

    expect(namesOf(code)).toEqual(["A, B, C, ...", "x, y"]);
  });

  it("builds no boundary for package, imports and a package comment", () => {
    const code = `// Package a does things.
package a

import (
	"fmt"
	"os"
)

import "strings"
`;

    expect(namesOf(code)).toEqual([]);
  });

  it("keeps function literals and local declarations inside their function", () => {
    const code = `package a

func Run() {
	type local struct{}
	const step = 1
	var total int
	work := func() {
		go func() {}()
	}
	work()
}

var handler = func() {}
`;

    expect(namesOf(code)).toEqual(["Run", "handler"]);
    expect(boundaryText(code, "Run")).toContain("go func() {}()");
  });

  it("keeps the doc comment above a declaration in its boundary", () => {
    const code = `package a

// Server answers requests.
// It is safe for concurrent use.
type Server struct{}

/*
Start begins serving.
*/
func (s *Server) Start() {}

//go:noinline
// Stop ends serving.
func (s *Server) Stop() {}
`;

    expect(boundaryText(code, "Server").split("\n")).toEqual([
      "// Server answers requests.",
      "// It is safe for concurrent use.",
      "type Server struct{}",
    ]);
    expect(boundaryText(code, "Server.Start")).toBe(
      "/*\nStart begins serving.\n*/\nfunc (s *Server) Start() {}",
    );
    expect(boundaryText(code, "Server.Stop")).toBe(
      "//go:noinline\n// Stop ends serving.\nfunc (s *Server) Stop() {}",
    );
  });

  it("keeps the doc comment above grouped, const and var declarations", () => {
    const code = `package a

// Colors name the supported colors.
const (
	Red = iota
	Green
)

// ErrNotFound is returned when the key is missing.
var ErrNotFound = errors.New("not found")
`;

    expect(boundaryText(code, "Red, Green").startsWith("// Colors name")).toBe(true);
    expect(boundaryText(code, "ErrNotFound").startsWith("// ErrNotFound is")).toBe(true);
  });

  it("does not attach a file header or a package comment to the first declaration", () => {
    const code = `// Copyright 2024 The Authors.
// Use of this source code is governed by a license.

// Package a does things.
package a

import "fmt"

func First() {}
`;

    expect(boundaryText(code, "First")).toBe("func First() {}");
  });

  it("does not attach a comment that a blank line separates from the declaration", () => {
    const code = `package a

// Section: helpers

func helper() {}
`;

    expect(boundaryText(code, "helper")).toBe("func helper() {}");
  });

  it("does not attach a comment that trails the code above", () => {
    const code = `package a

var count int // number of calls
func next() {}
`;

    expect(boundaryText(code, "count")).toBe("var count int // number of calls");
    expect(boundaryText(code, "next")).toBe("func next() {}");
  });

  it("returns the declarations around a syntax error and does not throw", () => {
    const code = `package a

func Ok() {}

func Bad( {
	x := ;
}

func AlsoOk() {}

type Fine struct{}
`;

    const result = parser.parse(code);
    expect(result.hasErrors).toBe(true);

    const names = parser.extractBoundaries(result.tree, code).map((b) => b.name);
    expect(names).toContain("Ok");
    expect(names).toContain("AlsoOk");
    expect(names).toContain("Fine");
  });

  it("finds declarations that follow a stray closing brace", () => {
    const code = "package a\n\nfunc Ok() {}\n}\n\nfunc After() {}\n";

    expect(parser.parse(code).hasErrors).toBe(true);
    expect(namesOf(code)).toEqual(["Ok", "After"]);
  });

  it("returns no boundaries for empty or declaration-free source", () => {
    const cases: Array<[label: string, code: string]> = [
      ["empty", ""],
      ["whitespace", "  \n\n"],
      ["package and imports only", 'package a\n\nimport "b"\n'],
      ["comments only", "// just a note\n"],
    ];

    for (const [label, code] of cases) {
      expect.soft(boundariesOf(code), label).toEqual([]);
    }
  });

  it("reports lines and bytes that point at the declaration text", () => {
    const code = "package a\n\nfunc one() {}\n";

    const boundary = boundariesOf(code).find((b) => b.name === "one");

    expect(boundary).toMatchObject({ startLine: 3, endLine: 3 });
    expect(boundary && code.slice(boundary.startByte, boundary.endByte)).toBe(
      "func one() {}",
    );
  });

  it("extracts valid boundaries from the parsed part of a file larger than the size limit", () => {
    const limitedParser = new GoParser(2000);
    let code = "package big\n";
    for (let i = 1; code.length < 5000; i++) {
      code += `\nfunc Part${i}() int {\n\treturn ${i}\n}\n`;
    }

    const result = limitedParser.parse(code);
    expect(result.hasErrors).toBe(true);

    const boundaries = limitedParser.extractBoundaries(result.tree, code);
    const names = boundaries.map((b) => b.name);
    expect(names).toContain("Part1");
    const declared = (code.match(/^func /gm) ?? []).length;
    expect(names.filter((n) => n?.startsWith("Part")).length).toBeLessThan(declared);
    for (const boundary of boundaries) {
      expect(boundary.startLine).toBeGreaterThan(0);
      expect(boundary.endLine).toBeGreaterThanOrEqual(boundary.startLine);
      expect(boundary.endByte).toBeGreaterThan(boundary.startByte);
      expect(boundary.endByte).toBeLessThanOrEqual(code.length);
    }
  });
});
