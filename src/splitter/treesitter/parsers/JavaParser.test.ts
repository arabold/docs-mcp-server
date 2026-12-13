/**
 * Tests for JavaParser - Java source code parsing and boundary extraction
 */

import { beforeEach, describe, expect, it } from "vitest";
import { JavaParser } from "./JavaParser";
import type { CodeBoundary } from "./types";

describe("JavaParser", () => {
  let parser: JavaParser;

  beforeEach(() => {
    parser = new JavaParser(30000);
  });

  /** The boundaries the parser finds in `code`. */
  const boundariesOf = (code: string) =>
    parser.extractBoundaries(parser.parse(code).tree, code);

  /** The names of the declarations the parser finds in `code`, in source order. */
  const namesOf = (code: string) =>
    boundariesOf(code)
      .map((b) => b.name)
      .filter((name) => name !== undefined);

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

  it("parses Java and flags syntax errors", () => {
    const cases: Array<[label: string, code: string, hasErrors: boolean]> = [
      ["valid code", "class A {\n  void run() {}\n}\n", false],
      ["syntax error", "class A {\n  void run( {\n  }\n}\n", true],
      ["empty", "", false],
    ];

    for (const [label, code, hasErrors] of cases) {
      const result = parser.parse(code);
      expect.soft(result.hasErrors, `${label}: hasErrors`).toBe(hasErrors);
      expect.soft(result.errorNodes.length > 0, `${label}: error nodes`).toBe(hasErrors);
    }
  });

  it("classifies top-level declarations of each kind as content", () => {
    const cases: Array<
      [
        label: string,
        code: string,
        expected: Array<Pick<CodeBoundary, "name" | "type" | "boundaryType">>,
      ]
    > = [
      [
        "class with constructor and method",
        `
public class Calculator {
  private int value;

  public Calculator(int start) {
    this.value = start;
  }

  public int add(int n) {
    return value + n;
  }
}
`,
        [
          { name: "Calculator", type: "class", boundaryType: "content" },
          { name: "Calculator", type: "function", boundaryType: "content" },
          { name: "add", type: "function", boundaryType: "content" },
        ],
      ],
      [
        "interface with abstract and default methods",
        `
public interface Shape {
  double area();

  default String describe() {
    return "area " + area();
  }
}
`,
        [
          { name: "Shape", type: "interface", boundaryType: "content" },
          { name: "area", type: "function", boundaryType: "content" },
          { name: "describe", type: "function", boundaryType: "content" },
        ],
      ],
      [
        "enum with a method",
        `
enum Level {
  LOW, HIGH;

  boolean isHigh() {
    return this == HIGH;
  }
}
`,
        [
          { name: "Level", type: "enum", boundaryType: "content" },
          { name: "isHigh", type: "function", boundaryType: "content" },
        ],
      ],
      [
        "record with compact constructor and method",
        `
record Point(int x, int y) {
  Point {
    if (x < 0) throw new IllegalArgumentException();
  }

  int sum() {
    return x + y;
  }
}
`,
        [
          { name: "Point", type: "class", boundaryType: "content" },
          { name: "Point", type: "function", boundaryType: "content" },
          { name: "sum", type: "function", boundaryType: "content" },
        ],
      ],
      [
        "annotation type",
        `
@interface Marker {
  String value() default "";
}
`,
        [{ name: "Marker", type: "interface", boundaryType: "content" }],
      ],
    ];

    for (const [label, code, expected] of cases) {
      const found = boundariesOf(code).map(({ name, type, boundaryType }) => ({
        name,
        type,
        boundaryType,
      }));
      expect.soft(found, label).toEqual(expected);
    }
  });

  /** The boundaries that anchor assembly: the structural ones. */
  const anchorsOf = (code: string) =>
    boundariesOf(code).filter((b) => b.boundaryType === "structural");

  it("anchors a nested type with a structural boundary over its first line", () => {
    const code = `public class Outer {
  /**
   * A nested type.
   */
  static class Inner {
    int field;

    void run() {}
  }
}
`;

    const anchors = anchorsOf(code);

    expect(anchors).toHaveLength(1);
    expect(anchors[0].name).toBeUndefined();
    expect(textOf(code, anchors[0])).toBe("  /**");
    expect(boundariesOf(code).find((b) => b.name === "Inner")?.boundaryType).toBe(
      "content",
    );
  });

  it("anchors each nested type once, at any depth", () => {
    const code = `class A {
  class B {
    class C {
      void run() {}
    }
  }

  interface D {
    void call();
  }
}
`;

    expect(anchorsOf(code).map((b) => textOf(code, b).trim())).toEqual([
      "class B {",
      "class C {",
      "interface D {",
    ]);
  });

  it("leaves a nested type on one line as searchable content", () => {
    const code = "class A {\n  record Pair(int left, int right) {}\n  void run() {}\n}\n";

    const nested = boundariesOf(code).find((b) => b.name === "Pair");

    expect(nested?.boundaryType).toBe("content");
    expect(textOf(code, nested ?? { startLine: 0, endLine: 0 })).toBe(
      "  record Pair(int left, int right) {}",
    );
    expect(anchorsOf(code)).toEqual([]);
  });

  it("leaves a nested type as content when a member starts on its first line", () => {
    const code =
      "class A {\n  static class B { void run() {}\n    void other() {}\n  }\n}\n";

    const nested = boundariesOf(code).find((b) => b.name === "B");

    expect(nested?.boundaryType).toBe("content");
    expect(anchorsOf(code)).toEqual([]);
    expect(boundariesOf(code).find((b) => b.name === "run")?.startLine).toBe(2);
  });

  it("anchors a nested type whose first line is a bare block comment opener", () => {
    const code =
      "class A {\n  /*\n   * Note.\n   */\n  static class B {\n    int x;\n  }\n}\n";

    expect(anchorsOf(code).map((b) => textOf(code, b))).toEqual(["  /*"]);
  });

  it("anchors a nested type whose first line is its signature, annotations included", () => {
    const code =
      "class A {\n  @Deprecated static class B {\n    int x;\n  }\n\n  static class C {\n    int y;\n  }\n}\n";

    expect(anchorsOf(code).map((b) => textOf(code, b).trim())).toEqual([
      "@Deprecated static class B {",
      "static class C {",
    ]);
  });

  it("leaves a nested type as content when a one-line Javadoc sits above it", () => {
    const code = `public class Outer {
  /** Builder for Outer instances with retry support. */
  public static final class Builder {
    private int retries = 3;

    public Builder retries(int r) { this.retries = r; return this; }
  }
}
`;

    const builder = boundariesOf(code).find((b) => b.name === "Builder");

    expect(anchorsOf(code)).toEqual([]);
    expect(builder?.boundaryType).toBe("content");
    expect(builder?.startLine).toBe(2);
  });

  it("leaves a nested type as content when a one-line block comment sits above it", () => {
    const code =
      "class A {\n  /* Plain comment. */\n  static class B {\n    int x;\n  }\n}\n";

    expect(anchorsOf(code)).toEqual([]);
  });

  it("leaves a nested type as content when a line comment sits above it", () => {
    const code =
      "class A {\n  // Line comment.\n  static class B {\n    int x;\n  }\n}\n";

    expect(anchorsOf(code)).toEqual([]);
  });

  it("leaves a nested type as content when the Javadoc text starts on its first line", () => {
    const code = `class A {
  /** Builder for A instances
   * with retry support.
   */
  static class B {
    int x;
  }
}
`;

    expect(anchorsOf(code)).toEqual([]);
  });

  it("leaves a nested type as content when a comment trails its opening brace", () => {
    const code = "class A {\n  static class B { // the builder\n    int x;\n  }\n}\n";

    expect(anchorsOf(code)).toEqual([]);
  });

  it("leaves a nested type as content when a field starts on its first line", () => {
    const code =
      "class A {\n  static class Inner { static final int LIMIT = 10;\n    void run() {}\n  }\n}\n";

    expect(anchorsOf(code)).toEqual([]);
  });

  it("leaves a nested enum as content when a constant starts on its first line", () => {
    const code = "class A {\n  enum Kind { TOOL,\n    PART;\n    void run() {}\n  }\n}\n";

    expect(anchorsOf(code)).toEqual([]);
  });

  it("leaves a nested type as content when an initializer starts on its first line", () => {
    const code = "class A {\n  static class B { static { init(); }\n    int x;\n  }\n}\n";

    expect(anchorsOf(code)).toEqual([]);
  });

  it("builds no boundary for package, imports, fields and initializers", () => {
    const code = `package org.example;

import java.util.List;
import static java.lang.Math.max;

class Holder {
  private static final int LIMIT = 10;
  private List<String> items;

  static {
    System.out.println("loaded");
  }

  {
    items = List.of();
  }
}
`;

    expect(namesOf(code)).toEqual(["Holder"]);
  });

  it("emits nested and inner types in source order", () => {
    const code = `
public class Outer {
  void outerMethod() {}

  class Inner {
    void innerMethod() {}

    class Deep {
      void deepMethod() {}
    }
  }

  static class Nested {}

  interface Callback {
    void call();
  }

  enum Mode { ON, OFF }
}
`;

    expect(namesOf(code)).toEqual([
      "Outer",
      "outerMethod",
      "Inner",
      "innerMethod",
      "Deep",
      "deepMethod",
      "Nested",
      "Callback",
      "call",
      "Mode",
    ]);
  });

  it("emits members of enum bodies and record bodies", () => {
    const code = `
enum Planet {
  EARTH(1.0), MARS(0.4);

  private final double gravity;

  Planet(double gravity) {
    this.gravity = gravity;
  }

  double weight(double mass) {
    return mass * gravity;
  }
}
`;

    expect(namesOf(code)).toEqual(["Planet", "Planet", "weight"]);
  });

  it("keeps lambdas, anonymous classes, local classes and enum constant bodies inside their owner", () => {
    const code = `
class Service {
  void start() {
    Runnable task = () -> {
      System.out.println("run");
    };
    Object anonymous = new Object() {
      @Override
      public String toString() {
        return "anonymous";
      }
    };
    class LocalHelper {
      void help() {}
    }
    new LocalHelper().help();
  }

  enum Op {
    PLUS {
      int apply(int a, int b) {
        return a + b;
      }
    };

    abstract int apply(int a, int b);
  }
}
`;

    expect(namesOf(code)).toEqual(["Service", "start", "Op", "apply"]);
  });

  it("keeps the Javadoc above a declaration in its boundary", () => {
    const code = `
/**
 * A documented class.
 */
public class Documented {
  /**
   * Adds two numbers.
   *
   * @param a first
   * @param b second
   */
  public int add(int a, int b) {
    return a + b;
  }
}
`;

    const classText = boundaryText(code, "Documented");
    expect(classText.startsWith("/**\n * A documented class.")).toBe(true);
    const methodText = boundaryText(code, "add");
    expect(methodText.startsWith("  /**\n   * Adds two numbers.")).toBe(true);
    expect(methodText).toContain("public int add(int a, int b)");
  });

  it("keeps annotations and modifiers with their declaration", () => {
    const code = `
@Entity
@Table(name = "users")
public class User {
  @Override
  @SuppressWarnings("unchecked")
  public String toString() {
    return "user";
  }
}
`;

    expect(boundaryText(code, "User").startsWith("@Entity\n@Table")).toBe(true);
    expect(boundaryText(code, "toString").startsWith("  @Override\n  @Suppress")).toBe(
      true,
    );
  });

  it("keeps Javadoc, annotations and line comments together", () => {
    const code = `
class Api {
  // Internal note
  /**
   * Fetches a value.
   */
  @Deprecated
  public String fetch() {
    return "x";
  }
}
`;

    const text = boundaryText(code, "fetch");
    expect(text.startsWith("  // Internal note")).toBe(true);
    expect(text).toContain("@Deprecated");
  });

  it("leaves detached and trailing comments out of the next declaration", () => {
    const code = `/* Copyright header */

class Api {
  int counter; // trailing note
  void first() {}

  // detached by a blank line

  void second() {}
}
`;

    expect(boundaryText(code, "Api").startsWith("class Api")).toBe(true);
    expect(boundaryText(code, "first")).toBe("  void first() {}");
    expect(boundaryText(code, "second")).toBe("  void second() {}");
  });

  it("names generic and varargs declarations by their identifier", () => {
    const code = `
public class Box<T extends Comparable<T>> {
  public <R> R map(java.util.function.Function<? super T, ? extends R> fn) {
    return fn.apply(null);
  }

  @SafeVarargs
  static <E> java.util.List<E> listOf(E... items) {
    return java.util.Arrays.asList(items);
  }
}

interface Repository<ID, E extends Entity<ID>> {
  java.util.Optional<E> find(ID id);
}
`;

    expect(namesOf(code)).toEqual(["Box", "map", "listOf", "Repository", "find"]);
  });

  it("returns the declarations around a syntax error and does not throw", () => {
    const code = `
class Broken {
  void ok() {}

  void bad( {
    int x = ;
  }

  void alsoOk() {}
}

class Fine {
  void run() {}
}
`;

    const result = parser.parse(code);
    expect(result.hasErrors).toBe(true);

    const names = parser.extractBoundaries(result.tree, code).map((b) => b.name);
    expect(names).toContain("Broken");
    expect(names).toContain("ok");
    expect(names).toContain("Fine");
    expect(names).toContain("run");
  });

  it("returns no boundaries for empty or declaration-free source", () => {
    const cases: Array<[label: string, code: string]> = [
      ["empty", ""],
      ["whitespace", "  \n\n"],
      ["package and imports only", "package a;\n\nimport b.C;\n"],
    ];

    for (const [label, code] of cases) {
      expect.soft(boundariesOf(code), label).toEqual([]);
    }
  });

  it("reports lines and bytes that point at the declaration text", () => {
    const code = `class A {
  void one() {}
}
`;

    const boundary = boundariesOf(code).find((b) => b.name === "one");

    expect(boundary).toMatchObject({ startLine: 2, endLine: 2 });
    expect(boundary && code.slice(boundary.startByte, boundary.endByte)).toBe(
      "void one() {}",
    );
  });

  it("extracts valid boundaries from the parsed part of a file larger than the size limit", () => {
    const limitedParser = new JavaParser(2000);
    let code = "package big;\n";
    for (let i = 1; code.length < 5000; i++) {
      code += `\nclass Part${i} {\n  int run() {\n    return ${i};\n  }\n}\n`;
    }

    const result = limitedParser.parse(code);
    expect(result.hasErrors).toBe(true);

    const boundaries = limitedParser.extractBoundaries(result.tree, code);
    const names = boundaries.map((b) => b.name);
    expect(names).toContain("Part1");
    const declared = (code.match(/^class /gm) ?? []).length;
    expect(names.filter((n) => n?.startsWith("Part")).length).toBeLessThan(declared);
    for (const boundary of boundaries) {
      expect(boundary.startLine).toBeGreaterThan(0);
      expect(boundary.endLine).toBeGreaterThanOrEqual(boundary.startLine);
      expect(boundary.endByte).toBeGreaterThan(boundary.startByte);
      expect(boundary.endByte).toBeLessThanOrEqual(code.length);
    }
  });
});
