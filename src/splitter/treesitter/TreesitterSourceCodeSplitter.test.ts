/**
 * Tests for TreesitterSourceCodeSplitter - Main splitter functionality
 */

import { beforeEach, describe, expect, it } from "vitest";
import type { Chunk, SplitterConfig } from "../types";
import { TreesitterSourceCodeSplitter } from "./TreesitterSourceCodeSplitter";

const mockConfig: SplitterConfig = {
  minChunkSize: 100,
  preferredChunkSize: 500,
  maxChunkSize: 1000,
};

describe("TreesitterSourceCodeSplitter", () => {
  let splitter: TreesitterSourceCodeSplitter;

  beforeEach(() => {
    splitter = new TreesitterSourceCodeSplitter(mockConfig);
  });

  describe("text splitting", () => {
    it("returns no chunks for empty or whitespace-only content", async () => {
      const cases: Array<[label: string, content: string]> = [
        ["empty", ""],
        ["whitespace only", "   \n  \t  \n  "],
      ];

      for (const [label, content] of cases) {
        expect.soft(await splitter.splitText(content), label).toEqual([]);
      }
    });

    it("picks a tree-sitter parser by content type and falls back to size-based splitting", async () => {
      const javascript = 'function hello() {\n  return "world";\n}\n';
      const python = 'def hello():\n    return "world"\n';
      const go = 'func hello() string {\n\treturn "world"\n}\n';
      const java = "class Greeter {\n  void hello() {}\n}\n";
      // A parsed file yields a chunk for the `hello` declaration; the fallback keeps the
      // whole file in one root-level chunk. Fallback rows use JavaScript, which the
      // TypeScript parser would split if the content type reached it.
      const parsed = [{ level: 1, path: ["hello"] }];
      const parsedJava = [
        { level: 1, path: ["Greeter"] },
        { level: 2, path: ["Greeter", "hello"] },
        { level: 1, path: ["Greeter"] },
      ];
      const fallback = [{ level: 0, path: [] }];
      const cases: Array<
        [contentType: string | undefined, code: string, expected: typeof parsed]
      > = [
        ["text/javascript", javascript, parsed],
        ["application/javascript", javascript, parsed],
        ["text/jsx", javascript, parsed],
        ["application/jsx", javascript, parsed],
        ["text/x-jsx", javascript, parsed],
        ["text/x-typescript", javascript, parsed],
        ["text/x-tsx", javascript, parsed],
        // MIME lookups ignore case.
        ["TEXT/JAVASCRIPT", javascript, parsed],
        // Not registered, but named after the language.
        ["application/x-javascript", javascript, parsed],
        ["text/python", python, parsed],
        ["text/x-python", python, parsed],
        ["application/python", python, parsed],
        ["application/x-python", python, parsed],
        ["TEXT/PYTHON", python, parsed],
        // A content type ending in a file extension picks the parser by extension.
        ["foo.py", python, parsed],
        ["text/x-go", go, parsed],
        ["TEXT/X-GO", go, parsed],
        ["main.go", go, parsed],
        ["text/x-java-source", java, parsedJava],
        ["text/x-java", java, parsedJava],
        ["TEXT/X-JAVA-SOURCE", java, parsedJava],
        ["Greeter.java", java, parsedJava],
        ["notes.rb", javascript, fallback],
        ["text/ruby", javascript, fallback],
        ["text/plain", javascript, fallback],
        [undefined, javascript, fallback],
      ];

      for (const [contentType, code, expected] of cases) {
        const chunks = await splitter.splitText(code, contentType);
        expect
          .soft(
            chunks.map((c) => ({ level: c.section.level, path: c.section.path })),
            String(contentType),
          )
          .toEqual(expected);
      }
    });

    it("should handle parse errors gracefully", async () => {
      const invalidCode = `
        function hello( {
          return "world";
        }
      `;

      const chunks = await splitter.splitText(invalidCode, "text/javascript");
      expect(chunks.length).toBeGreaterThan(0);
    });

    it("should create semantic chunks at function boundaries", async () => {
      const code = `
        // Utility functions
        
        function calculateSum(a, b) {
          return a + b;
        }
        
        class Calculator {
          multiply(x, y) {
            return x * y;
          }
        }
        
        const divide = (a, b) => {
          return a / b;
        };
      `;

      const chunks = await splitter.splitText(code, "text/javascript");

      // Should create multiple chunks for semantic boundaries
      expect(chunks.length).toBeGreaterThanOrEqual(3);

      // Should have semantic hierarchical paths
      const pathStrings = chunks.map((chunk) => chunk.section.path.join(" > "));
      expect(pathStrings.some((path) => path.includes("calculateSum"))).toBe(true);
      expect(pathStrings.some((path) => path.includes("Calculator"))).toBe(true);
      expect(pathStrings.some((path) => path.includes("divide"))).toBe(true);

      // All chunks should be marked as code
      chunks.forEach((chunk) => {
        expect(chunk.types).toContain("code");
      });

      // Function chunks should contain complete function definitions
      const funcChunk = chunks.find((chunk) =>
        chunk.section.path.some((p) => p.includes("calculateSum")),
      );
      expect(funcChunk?.content).toContain("function calculateSum");
      expect(funcChunk?.content).toContain("return a + b");
    });
  });

  describe("hierarchical structure", () => {
    it("should create correct hierarchy levels", async () => {
      const code = `
        class UserService {
          constructor(apiKey) {
            this.apiKey = apiKey;
          }
          
          getUser(id) {
            return this.fetch(id);
          }
        }
        
        function globalFunction() {
          return "global";
        }
      `;

      const chunks = await splitter.splitText(code, "text/javascript");

      // Find specific chunks
      const classChunks = chunks.filter(
        (chunk) =>
          chunk.section.path.length === 1 && chunk.section.path[0] === "UserService",
      );
      const constructorChunk = chunks.find(
        (chunk) =>
          chunk.section.path.length === 2 &&
          chunk.section.path[0] === "UserService" &&
          chunk.section.path[1] === "constructor",
      );
      const methodChunk = chunks.find(
        (chunk) =>
          chunk.section.path.length === 2 &&
          chunk.section.path[0] === "UserService" &&
          chunk.section.path[1] === "getUser",
      );
      const globalFunctionChunk = chunks.find(
        (chunk) =>
          chunk.section.path.length === 1 && chunk.section.path[0] === "globalFunction",
      );

      // Verify hierarchy levels
      expect(classChunks.length).toBeGreaterThan(0);
      classChunks.forEach((chunk) => {
        expect(chunk.section.level).toBe(1); // Class is level 1
        expect(chunk.section.path).toEqual(["UserService"]);
      });
      // The class chunk holds the declaration; each method gets its own chunk.
      expect(classChunks[0].content).toContain("class UserService");

      expect(constructorChunk?.section.level).toBe(2); // Method is level 2
      expect(constructorChunk?.section.path).toEqual(["UserService", "constructor"]);

      expect(methodChunk?.section.level).toBe(2); // Method is level 2
      expect(methodChunk?.section.path).toEqual(["UserService", "getUser"]);
      expect(methodChunk?.content).toContain("getUser(id)");

      expect(globalFunctionChunk?.section.level).toBe(1); // Global function is level 1
      expect(globalFunctionChunk?.section.path).toEqual(["globalFunction"]);
    });

    it("should handle inline documentation with functions and methods", async () => {
      const code = `
        /**
         * Calculates the sum of two numbers
         * @param {number} a First number
         * @param {number} b Second number
         * @returns {number} Sum of a and b
         */
        function calculateSum(a, b) {
          return a + b;
        }
        
        class Calculator {
          /**
           * Multiplies two numbers
           * @param {number} x First factor
           * @param {number} y Second factor
           */
          multiply(x, y) {
            return x * y;
          }
        }
      `;

      const chunks = await splitter.splitText(code, "text/javascript");

      // Find function chunk with JSDoc
      const functionChunk = chunks.find((chunk) =>
        chunk.section.path.includes("calculateSum"),
      );
      expect(functionChunk).toBeDefined();
      expect(functionChunk!.content).toContain("/**");
      expect(functionChunk!.content).toContain("Calculates the sum");
      expect(functionChunk!.content).toContain("@param");
      expect(functionChunk!.content).toContain("function calculateSum");

      // Find method chunk with JSDoc
      const methodChunk = chunks.find(
        (chunk) =>
          chunk.section.path.length === 2 &&
          chunk.section.path[0] === "Calculator" &&
          chunk.section.path[1] === "multiply",
      );
      expect(methodChunk).toBeDefined();
      expect(methodChunk!.content).toContain("/**");
      expect(methodChunk!.content).toContain("Multiplies two numbers");
      expect(methodChunk!.content).toContain("multiply(x, y)");
    });

    it("should handle global code and variables", async () => {
      const code = `
        import { Logger } from './logger';
        import fs from 'fs';
        
        const API_KEY = process.env.API_KEY;
        let globalCounter = 0;
        
        class Service {
          process() {
            return "processed";
          }
        }
        
        function helper() {
          return "help";
        }
        
        // Global initialization code
        console.log("Application starting...");
        globalCounter++;
      `;

      const chunks = await splitter.splitText(code, "text/javascript");

      // Should have global code chunks (at root level)
      const globalChunks = chunks.filter(
        (chunk) => chunk.section.level === 0 && chunk.section.path.length === 0,
      );
      expect(globalChunks.length).toBeGreaterThan(0);

      // Check that imports are captured
      const hasImports = chunks.some(
        (chunk) =>
          chunk.content.includes("import { Logger }") ||
          chunk.content.includes("import fs"),
      );
      expect(hasImports).toBe(true);

      // Check that global variables are captured
      const hasGlobalVars = chunks.some(
        (chunk) =>
          chunk.content.includes("const API_KEY") ||
          chunk.content.includes("let globalCounter"),
      );
      expect(hasGlobalVars).toBe(true);

      // Check that global code at end is captured
      const hasGlobalCode = chunks.some(
        (chunk) =>
          chunk.section.level === 0 &&
          (chunk.content.includes("console.log") ||
            chunk.content.includes("globalCounter++")),
      );
      expect(hasGlobalCode).toBe(true);

      // Verify semantic boundaries still work
      const serviceChunk = chunks.find((chunk) => chunk.section.path.includes("Service"));
      expect(serviceChunk).toBeDefined();

      const helperChunk = chunks.find((chunk) => chunk.section.path.includes("helper"));
      expect(helperChunk).toBeDefined();
    });

    it("reconstructs code whose docstring holds a fenced example larger than the max size", async () => {
      const example = Array.from({ length: 60 }, (_, i) => `    result_${i} = run(${i})`);
      const code = [
        "def run_all():",
        '    """Runs every step.',
        "",
        "    ```python",
        ...example,
        "    ```",
        '    """',
        "    return None",
        "",
      ].join("\n");

      const chunks = await splitter.splitText(code, "text/python");

      expect(code.length).toBeGreaterThan(mockConfig.maxChunkSize);
      for (const chunk of chunks) {
        expect.soft(chunk.content.length).toBeLessThanOrEqual(mockConfig.maxChunkSize);
      }
      // No fence lines are added to source code.
      expect(chunks.map((chunk) => chunk.content).join("")).toBe(code);
    });

    it("splits code holding one token longer than the max size instead of failing", async () => {
      const code = `def f():\n    return 1\n\nBLOB = "${"a".repeat(1500)}"\n\ndef g():\n    return 2\n`;

      const chunks = await splitter.splitText(code, "text/x-python");

      for (const chunk of chunks) {
        expect.soft(chunk.content.length).toBeLessThanOrEqual(mockConfig.maxChunkSize);
      }
      expect(chunks.map((chunk) => chunk.content).join("")).toBe(code);
    });

    it("should enable perfect reconstruction of complex code", async () => {
      const complexCode = `import React from 'react';
import { useState, useEffect } from 'react';

const API_URL = process.env.REACT_APP_API_URL;

/**
 * User management service
 */
class UserService {
  constructor(apiKey) {
    this.apiKey = apiKey;
    this.cache = new Map();
  }

  /**
   * Fetches user by ID
   */
  async getUser(id) {
    if (this.cache.has(id)) {
      return this.cache.get(id);
    }
    
    const user = await fetch(\`\${API_URL}/users/\${id}\`);
    this.cache.set(id, user);
    return user;
  }

  clearCache() {
    this.cache.clear();
  }
}

/**
 * Utility function for data processing
 */
function processUserData(data) {
  return data.map(user => ({
    id: user.id,
    name: user.fullName,
    active: user.status === 'active'
  }));
}

// Global service instance
const userService = new UserService(API_URL);

export default userService;
export { processUserData };`;

      const chunks = await splitter.splitText(complexCode, "text/javascript");

      // CRITICAL TEST: Perfect reconstruction
      const reconstructed = chunks.map((chunk) => chunk.content).join("");

      expect(reconstructed).toBe(complexCode);

      // Verify we have comprehensive coverage
      expect(chunks.length).toBeGreaterThan(5); // Should have multiple semantic chunks

      // Verify hierarchical structure is preserved
      const hasClassLevel1 = chunks.some(
        (chunk) =>
          chunk.section.level === 1 && chunk.section.path.includes("UserService"),
      );
      const hasMethodsLevel2 = chunks.some(
        (chunk) =>
          chunk.section.level === 2 &&
          chunk.section.path.length === 2 &&
          chunk.section.path[0] === "UserService",
      );
      const hasGlobalFunction = chunks.some(
        (chunk) =>
          chunk.section.level === 1 && chunk.section.path.includes("processUserData"),
      );
      const hasGlobalCode = chunks.some(
        (chunk) => chunk.section.level === 0 && chunk.section.path.length === 0,
      );

      expect(hasClassLevel1).toBe(true);
      expect(hasMethodsLevel2).toBe(true);
      expect(hasGlobalFunction).toBe(true);
      expect(hasGlobalCode).toBe(true);
    });

    it("should handle leading whitespace and newlines correctly", async () => {
      const codeWithLeadingWhitespace = `

  
  /** Leading whitespace and newlines above */
  class TestClass {
    method() {
      return "test";
    }
  }`;

      const chunks = await splitter.splitText(
        codeWithLeadingWhitespace,
        "text/javascript",
      );

      // Should not create a separate whitespace chunk at level 0
      const whitespaceOnlyChunks = chunks.filter(
        (chunk) =>
          chunk.section.level === 0 &&
          chunk.section.path.length === 0 &&
          chunk.content.trim() === "",
      );
      expect(whitespaceOnlyChunks).toHaveLength(0);

      // Class chunk should exist and be at proper level 1
      const classChunk = chunks.find((chunk) => chunk.section.path.includes("TestClass"));
      expect(classChunk).toBeDefined();
      expect(classChunk!.section.level).toBe(1);
      expect(classChunk!.section.path).toEqual(["TestClass"]);

      // Method chunk should exist and be at level 2
      const methodChunk = chunks.find(
        (chunk) =>
          chunk.section.path.length === 2 &&
          chunk.section.path[0] === "TestClass" &&
          chunk.section.path[1] === "method",
      );
      expect(methodChunk).toBeDefined();
      expect(methodChunk!.section.level).toBe(2);

      // Leading whitespace should be included in the first semantic chunk
      expect(classChunk!.content).toMatch(/^\s*\/\*\*/);

      // Minimum level should be 1 (not degraded to 0 by GreedySplitter)
      const minLevel = Math.min(...chunks.map((c) => c.section.level));
      expect(minLevel).toBe(1);
    });

    it("does not over-fragment method bodies into micro-chunks (TypeScript)", async () => {
      const tsCode = `
        export class DocumentRetrieverService {
          private documentStore: any;

          constructor(documentStore: any) {
            this.documentStore = documentStore;
          }

          private async getRelatedChunkIds(
            library: string,
            version: string,
            doc: any,
            siblingLimit = 2,
            childLimit = 5,
          ): Promise<{
            url: string;
            hitId: string;
            relatedIds: Set<string>;
            score: number;
          }> {
            const id = doc.id as string;
            for (let i = 0; i < 3; i++) {
              // loop body
              if (i === 2) {
                // inner branch
              }
            }
            return { url: "", hitId: id, relatedIds: new Set(), score: 1 };
          }

          async search(
            library: string,
            version: string | null | undefined,
            query: string,
            limit?: number,
          ): Promise<any[]> {
            return [];
          }
        }
      `;

      const tsSplitter = new TreesitterSourceCodeSplitter(mockConfig);
      const chunks = await tsSplitter.splitText(tsCode, "text/x-typescript");

      const methodChunks = chunks.filter(
        (c) => c.section.path.join("/") === "DocumentRetrieverService/getRelatedChunkIds",
      );
      expect(methodChunks.length).toBe(1);

      const nestedUnderMethod = chunks.filter(
        (c) =>
          c.section.path.length > 2 &&
          c.section.path[0] === "DocumentRetrieverService" &&
          c.section.path[1] === "getRelatedChunkIds",
      );
      expect(nestedUnderMethod.length).toBe(0);

      const classChunk2 = chunks.find(
        (c) =>
          c.section.path.length === 1 && c.section.path[0] === "DocumentRetrieverService",
      );
      expect(classChunk2).toBeDefined();
      const constructorChunk = chunks.find(
        (c) => c.section.path.join("/") === "DocumentRetrieverService/constructor",
      );
      expect(constructorChunk).toBeDefined();
      const searchChunks = chunks.filter(
        (c) => c.section.path.join("/") === "DocumentRetrieverService/search",
      );
      expect(searchChunks.length).toBeGreaterThanOrEqual(1);
    });

    it("should handle Python code with proper hierarchical structure", async () => {
      const pythonCode = `import os
import sys
from typing import List, Dict

# Global configuration
DEBUG = True
CONFIG_FILE = "settings.json"

# Helper comment before function
def load_config(filename: str) -> Dict:
    """
    Load configuration from a JSON file.
    
    Args:
        filename: Path to the config file
        
    Returns:
        Configuration dictionary
    """
    with open(filename, 'r') as f:
        return json.load(f)

class DataProcessor:
    """A class for processing data with various methods."""
    
    def __init__(self, config_path: str):
        """Initialize the processor with configuration."""
        self.config = load_config(config_path)
        self.processed_count = 0
    
    def process_item(self, item: Dict) -> Dict:
        """Process a single data item."""
        def local_helper():
            # This should be suppressed
            return "helper"
        
        # Process the item
        result = {
            'id': item.get('id'),
            'processed': True,
            'timestamp': time.now()
        }
        self.processed_count += 1
        return result
    
    async def process_batch(self, items: List[Dict]) -> List[Dict]:
        """Process a batch of items asynchronously."""
        results = []
        for item in items:
            result = self.process_item(item)
            results.append(result)
        return results

# Global instance
processor = DataProcessor(CONFIG_FILE)`;

      const chunks = await splitter.splitText(pythonCode, "text/python");

      // CRITICAL: Perfect reconstruction test
      const reconstructed = chunks.map((chunk) => chunk.content).join("");
      expect(reconstructed).toBe(pythonCode);

      // Should have multiple chunks for different semantic boundaries
      expect(chunks.length).toBeGreaterThan(5);

      // Check import statements
      const importChunks = chunks.filter((c) =>
        c.section.path.some((p) => p.includes("import")),
      );
      expect(importChunks.length).toBeGreaterThan(0);

      // Check function boundary
      const loadConfigChunks = chunks.filter((c) =>
        c.section.path.includes("load_config"),
      );
      expect(loadConfigChunks.length).toBe(1);
      expect(loadConfigChunks[0].section.level).toBe(1);
      expect(loadConfigChunks[0].content).toContain("# Helper comment before function");
      expect(loadConfigChunks[0].content).toContain('"""');
      expect(loadConfigChunks[0].content).toContain(
        "Load configuration from a JSON file",
      );

      // Check class boundary
      const classChunks = chunks.filter((c) => c.section.path.includes("DataProcessor"));
      expect(classChunks.length).toBeGreaterThan(0);
      const mainClassChunk = classChunks.find((c) => c.section.path.length === 1);
      expect(mainClassChunk).toBeDefined();
      expect(mainClassChunk!.section.level).toBe(1);
      expect(mainClassChunk!.types).not.toContain("structural");

      // Check method boundaries
      const methodChunks = chunks.filter(
        (c) => c.section.path.length === 2 && c.section.path[0] === "DataProcessor",
      );
      expect(methodChunks.length).toBeGreaterThanOrEqual(3); // __init__, process_item, process_batch

      const initMethod = methodChunks.find((c) => c.section.path[1] === "__init__");
      expect(initMethod).toBeDefined();
      expect(initMethod!.section.level).toBe(2);
      expect(initMethod!.types).toContain("code");

      const processMethod = methodChunks.find(
        (c) => c.section.path[1] === "process_item",
      );
      expect(processMethod).toBeDefined();
      expect(processMethod!.section.level).toBe(2);
      // Should NOT have local_helper as separate chunk (suppressed)
      const localHelperChunks = chunks.filter((c) =>
        c.section.path.some((p) => p.includes("local_helper")),
      );
      expect(localHelperChunks.length).toBe(0);

      const asyncMethod = methodChunks.find((c) => c.section.path[1] === "process_batch");
      expect(asyncMethod).toBeDefined();
      expect(asyncMethod!.section.level).toBe(2);
      expect(asyncMethod!.content).toContain("async def process_batch");

      // Check global code chunks
      const globalChunks = chunks.filter(
        (c) => c.section.level === 0 && c.section.path.length === 0,
      );
      expect(globalChunks.length).toBeGreaterThan(0);

      // Top-level imports and the class declaration are searchable, so no chunk is structural
      const importChunk = chunks.find((c) => c.content.includes("import os"));
      expect(importChunk?.types).toEqual(["code"]);
      expect(chunks.filter((c) => c.types.includes("structural"))).toEqual([]);
    });
  });

  describe("structural declarations", () => {
    const typeScriptSource = `/** Retries failed requests with exponential backoff. */
@Injectable()
export class RetryPolicy {
  /** Default number of attempts. */
  static readonly DEFAULT_ATTEMPTS = 3;
  private baseDelayMs = 200;

  next(attempt: number): number {
    return this.baseDelayMs * 2 ** attempt;
  }
}

export namespace Retries {
  /** Policy for idempotent calls. */
  export class Idempotent {
    private readonly attempts = 5;

    run(): void {}
  }

  export function none(): void {}
}
`;

    const pythonSource = `import os
from typing import Dict


@dataclass
class RetryPolicy:
    """Retries failed requests with exponential backoff."""

    MAX_ATTEMPTS = 3
    base_delay_ms = 200

    class Backoff:
        """Delay curve between attempts."""

        factor = 2

        def delay(self, attempt):
            return self.factor ** attempt

    def next(self, attempt):
        return self.base_delay_ms * 2 ** attempt
`;

    /** The chunk that holds `text`; fails the test when none does. */
    const chunkWith = (chunks: Chunk[], text: string): Chunk => {
      const found = chunks.find((c) => c.content.includes(text));
      expect(found, `chunk with ${text}`).toBeDefined();
      return found as Chunk;
    };

    it("keeps the doc comment, decorator, signature, constant and field of a TypeScript class in one chunk that search can find", async () => {
      const chunks = await splitter.splitText(typeScriptSource, "text/typescript");

      const header = chunkWith(chunks, "Retries failed requests");
      expect(header.section.path).toEqual(["RetryPolicy"]);
      expect(header.types).toEqual(["code"]);
      for (const text of [
        "@Injectable()",
        "export class RetryPolicy",
        "Default number of attempts.",
        "DEFAULT_ATTEMPTS = 3",
        "baseDelayMs = 200",
      ]) {
        expect.soft(header.content, text).toContain(text);
      }
    });

    it("keeps the doc comment and field of a nested TypeScript class in a chunk that search can find", async () => {
      const chunks = await splitter.splitText(typeScriptSource, "text/typescript");

      const header = chunkWith(chunks, "Policy for idempotent calls.");
      expect(header.section.path).toEqual(["Retries", "Idempotent"]);
      expect(header.types).toEqual(["code"]);
      expect(header.content).toContain("attempts = 5");
    });

    it("opens a TypeScript class nested in a namespace with an empty structural chunk", async () => {
      const chunks = await splitter.splitText(typeScriptSource, "text/typescript");

      const structural = chunks.filter((c) => c.types.includes("structural"));
      expect(structural.map((c) => [c.section.path.join("."), c.content])).toEqual([
        ["Retries.Idempotent", ""],
      ]);
      const anchor = chunks.indexOf(structural[0]);
      expect(chunks[anchor + 1].section.path).toEqual(["Retries", "Idempotent"]);
      expect(chunks[anchor + 1].content).toContain("Policy for idempotent calls.");
    });

    it("splits TypeScript source into chunks that rebuild it and stay within the max size", async () => {
      const chunks = await splitter.splitText(typeScriptSource, "text/typescript");

      expect(chunks.map((c) => c.content).join("")).toBe(typeScriptSource);
      for (const chunk of chunks) {
        expect.soft(chunk.content.length).toBeLessThanOrEqual(mockConfig.maxChunkSize);
      }
    });

    it("keeps the docstring, constant and field of a Python class in one chunk that search can find", async () => {
      const chunks = await splitter.splitText(pythonSource, "text/x-python");

      const header = chunkWith(chunks, "Retries failed requests");
      expect(header.section.path).toEqual(["RetryPolicy"]);
      expect(header.types).toEqual(["code"]);
      for (const text of [
        "class RetryPolicy:",
        "MAX_ATTEMPTS = 3",
        "base_delay_ms = 200",
      ]) {
        expect.soft(header.content, text).toContain(text);
      }
    });

    it("keeps the decorators of a Python class and function in the chunk of their declaration", async () => {
      const code = `import os


@dataclass(frozen=True)
@final
class Point:
    x = 1

    @property
    def norm(self):
        return self.x


# Cached lookups.
@cache
def lookup(key):
    return key
`;
      const chunks = await splitter.splitText(code, "text/x-python");

      const point = chunkWith(chunks, "@dataclass(frozen=True)");
      expect(point.section.path).toEqual(["Point"]);
      expect(point.types).toEqual(["code"]);
      expect(point.content).toContain("@final\nclass Point:");
      const norm = chunkWith(chunks, "@property");
      expect(norm.section.path).toEqual(["Point", "norm"]);
      expect(norm.content).toContain("@property\n    def norm(self):");
      const lookup = chunkWith(chunks, "@cache");
      expect(lookup.section.path).toEqual(["lookup"]);
      expect(lookup.content).toContain("# Cached lookups.\n@cache\ndef lookup(key):");
      expect(
        chunks.filter((c) => c.section.path.length === 0 && c.content.includes("@")),
      ).toEqual([]);
      expect(chunks.map((c) => c.content).join("")).toBe(code);
    });

    it("opens a nested decorated Python class with the empty anchor before its decorators", async () => {
      const code = `class Outer:
    x = 1

    @dataclass
    @final
    class Inner:
        y = 2

        def run(self):
            pass
`;
      const chunks = await splitter.splitText(code, "text/x-python");

      const anchor = chunks.findIndex((c) => c.types.includes("structural"));
      expect(chunks[anchor].section.path).toEqual(["Outer", "Inner"]);
      expect(chunks[anchor].content).toBe("");
      expect(chunks[anchor + 1].section.path).toEqual(["Outer", "Inner"]);
      expect(chunks[anchor + 1].content.trimStart().startsWith("@dataclass")).toBe(true);
      expect(chunks.map((c) => c.content).join("")).toBe(code);
      for (const chunk of chunks) {
        expect.soft(chunk.content.length).toBeLessThanOrEqual(mockConfig.maxChunkSize);
      }
    });

    it("keeps the imports of a Python module in a chunk that search can find", async () => {
      const chunks = await splitter.splitText(pythonSource, "text/x-python");

      expect(chunkWith(chunks, "import os").types).toEqual(["code"]);
      expect(chunkWith(chunks, "from typing import Dict").types).toEqual(["code"]);
    });

    it("keeps the docstring and field of a nested Python class in a chunk that search can find", async () => {
      const chunks = await splitter.splitText(pythonSource, "text/x-python");

      const header = chunkWith(chunks, "Delay curve between attempts.");
      expect(header.section.path).toEqual(["RetryPolicy", "Backoff"]);
      expect(header.types).toEqual(["code"]);
      expect(header.content).toContain("factor = 2");
    });

    it("opens a nested Python class with an empty structural chunk", async () => {
      const chunks = await splitter.splitText(pythonSource, "text/x-python");

      const structural = chunks.filter((c) => c.types.includes("structural"));
      expect(structural.map((c) => [c.section.path.join("."), c.content])).toEqual([
        ["RetryPolicy.Backoff", ""],
      ]);
    });

    it("splits Python source into chunks that rebuild it and stay within the max size", async () => {
      const chunks = await splitter.splitText(pythonSource, "text/x-python");

      expect(chunks.map((c) => c.content).join("")).toBe(pythonSource);
      for (const chunk of chunks) {
        expect.soft(chunk.content.length).toBeLessThanOrEqual(mockConfig.maxChunkSize);
      }
    });

    it("leaves a top-level class without a structural chunk", async () => {
      const chunks = await splitter.splitText(
        "export class Plain {\n  value = 1;\n\n  run(): void {}\n}\n",
        "text/typescript",
      );

      expect(chunks.filter((c) => c.types.includes("structural"))).toEqual([]);
    });
  });

  describe("Go", () => {
    const goSource = `// Package inventory keeps track of warehouse items.
package inventory

import (
\t"errors"
\t"fmt"
)

// ErrFull is returned when the inventory has no room left.
var ErrFull = errors.New("inventory full")

// Kind classifies an item.
type Kind int

const (
\t// Tool is a hand tool.
\tTool Kind = iota
\t// Part is a spare part.
\tPart
)

// Inventory holds items.
// It is not safe for concurrent use.
type Inventory[T fmt.Stringer] struct {
\titems []T
\tlimit int
}

// New creates an empty inventory.
func New[T fmt.Stringer](limit int) *Inventory[T] {
\treturn &Inventory[T]{limit: limit}
}

// Add stores an item.
func (inv *Inventory[T]) Add(item T) error {
\tif len(inv.items) >= inv.limit {
\t\treturn ErrFull
\t}
\taudit := func() { fmt.Println("added", item) }
\taudit()
\tinv.items = append(inv.items, item)
\treturn nil
}

// Len returns the number of items.
func (inv Inventory[T]) Len() int {
\treturn len(inv.items)
}
`;

    it("gives each declaration its own chunk, with methods named after their receiver", async () => {
      const chunks = await splitter.splitText(goSource, "text/x-go");

      const paths = chunks.map((c) => c.section.path.join("."));
      expect(paths).toEqual([
        "", // package comment, package clause and imports
        "ErrFull",
        "Kind",
        "Tool, Part",
        "Inventory",
        "New",
        "Inventory.Add",
        "Inventory.Len",
      ]);
      expect(chunks.map((c) => c.section.level)).toEqual([0, 1, 1, 1, 1, 1, 1, 1]);
    });

    it("starts a declaration's chunk with its doc comment", async () => {
      const chunks = await splitter.splitText(goSource, "text/x-go");

      const chunkOf = (path: string) =>
        chunks.find((c) => c.section.path.join(".") === path)?.content.trimStart();
      expect(chunkOf("Inventory")?.startsWith("// Inventory holds items.\n//")).toBe(
        true,
      );
      expect(chunkOf("Inventory.Add")?.startsWith("// Add stores an item.\nfunc")).toBe(
        true,
      );
      expect(chunkOf("Tool, Part")?.startsWith("const (")).toBe(true);
      expect(chunkOf("")?.startsWith("// Package inventory")).toBe(true);
      expect(chunkOf("")).not.toContain("ErrFull");
    });

    it("keeps function literals inside their function's chunk", async () => {
      const chunks = await splitter.splitText(goSource, "text/x-go");

      const add = chunks.filter((c) => c.section.path.join(".") === "Inventory.Add");
      expect(add).toHaveLength(1);
      expect(add[0].content).toContain("audit := func()");
    });

    it("types every chunk as content, so each declaration can be a search match", async () => {
      const chunks = await splitter.splitText(goSource, "text/x-go");

      for (const chunk of chunks) {
        expect.soft(chunk.types, chunk.section.path.join(".")).toEqual(["code"]);
      }
    });

    it("reconstructs the file from its chunks and keeps every chunk within the max size", async () => {
      const chunks = await splitter.splitText(goSource, "text/x-go");

      expect(chunks.map((c) => c.content).join("")).toBe(goSource);
      for (const chunk of chunks) {
        expect.soft(chunk.content.length).toBeLessThanOrEqual(mockConfig.maxChunkSize);
      }
    });

    it("splits a function longer than the max size and keeps the pieces in the function's path", async () => {
      const statements = Array.from(
        { length: 80 },
        (_, i) => `\ttotal += compute(${i}, "step ${i}")`,
      );
      const source = [
        "package batch",
        "",
        "// Run adds up every step.",
        "func (b *Batch) Run() int {",
        "\ttotal := 0",
        ...statements,
        "\treturn total",
        "}",
        "",
      ].join("\n");

      const chunks = await splitter.splitText(source, "text/x-go");

      const runChunks = chunks.filter((c) => c.section.path.join(".") === "Batch.Run");
      expect(source.length).toBeGreaterThan(mockConfig.maxChunkSize);
      expect(runChunks.length).toBeGreaterThan(1);
      expect(runChunks[0].content.trimStart().startsWith("// Run adds up")).toBe(true);
      for (const chunk of chunks) {
        expect.soft(chunk.content.length).toBeLessThanOrEqual(mockConfig.maxChunkSize);
      }
      expect(chunks.map((c) => c.content).join("")).toBe(source);
    });

    it("uses the declarations around a syntax error", async () => {
      const source = [
        "package broken",
        "",
        "func Ok() {}",
        "",
        "func Bad( {",
        "\tx := ;",
        "}",
        "",
        "func AlsoOk() {}",
        "",
      ].join("\n");

      const chunks = await splitter.splitText(source, "text/x-go");

      expect(chunks.map((c) => c.content).join("")).toBe(source);
      const paths = chunks.map((c) => c.section.path.join("."));
      expect(paths).toContain("Ok");
      expect(paths).toContain("AlsoOk");
    });
  });

  describe("Java", () => {
    const javaSource = `package org.example.inventory;

import java.util.ArrayList;
import java.util.List;

/**
 * Keeps track of the items in a warehouse.
 */
@SuppressWarnings("unused")
public class Inventory {
  private static final int LIMIT = 100;

  private final List<String> items = new ArrayList<>();

  static {
    System.out.println("inventory loaded");
  }

  /** Creates an empty inventory. */
  public Inventory() {}

  /**
   * Adds an item.
   *
   * @param name the item name
   * @return true when the item was added
   */
  @Deprecated
  public <T extends CharSequence> boolean add(T name) {
    if (items.size() >= LIMIT) {
      return false;
    }
    Runnable audit = () -> System.out.println("added " + name);
    audit.run();
    return items.add(name.toString());
  }

  public enum Kind {
    TOOL,
    PART;

    boolean isTool() {
      return this == TOOL;
    }
  }

  public record Entry(String name, Kind kind) {
    Entry {
      if (name == null) {
        throw new IllegalArgumentException("name");
      }
    }
  }

  interface Visitor {
    void visit(String item);
  }

  public void accept(Visitor visitor) {
    for (String item : items) {
      visitor.visit(item);
    }
  }
}
`;

    it("gives each declaration its own chunk with the enclosing types in its path", async () => {
      const chunks = await splitter.splitText(javaSource, "text/x-java-source");

      const paths = chunks
        .filter((c) => c.content !== "")
        .map((c) => c.section.path.join("."));
      expect(paths).toEqual([
        "", // package and imports
        "Inventory", // Javadoc, annotation, header, fields, static initializer
        "Inventory.Inventory", // constructor
        "Inventory.add",
        "Inventory.Kind", // header and constants
        "Inventory.Kind.isTool",
        "Inventory.Kind",
        "Inventory.Entry",
        "Inventory.Entry.Entry",
        "Inventory.Entry",
        "Inventory.Visitor",
        "Inventory.Visitor.visit",
        "Inventory.Visitor",
        "Inventory.accept",
        "Inventory",
      ]);
    });

    it("starts a declaration's chunk with its Javadoc and annotations", async () => {
      const chunks = await splitter.splitText(javaSource, "text/x-java-source");

      const classChunk = chunks.find(
        (c) => c.section.path.join(".") === "Inventory" && c.content !== "",
      );
      expect(classChunk?.content.startsWith("/**\n * Keeps track")).toBe(true);
      expect(classChunk?.content).toContain('@SuppressWarnings("unused")');
      const addChunk = chunks.find((c) => c.section.path.join(".") === "Inventory.add");
      expect(addChunk?.content.trimStart().startsWith("/**\n   * Adds an item.")).toBe(
        true,
      );
      expect(addChunk?.content).toContain("@Deprecated");
      expect(addChunk?.content).toContain("audit.run();");
    });

    it("leaves the chunks of top-level types and methods without a structural chunk", async () => {
      const chunks = await splitter.splitText(javaSource, "text/x-java-source");

      const structuralPaths = chunks
        .filter((c) => c.types.includes("structural"))
        .map((c) => c.section.path.join("."));
      expect(structuralPaths).not.toContain("Inventory");
      expect(structuralPaths).not.toContain("Inventory.add");
      expect(structuralPaths).not.toContain("");
    });

    it("opens each nested type with an empty structural chunk", async () => {
      const chunks = await splitter.splitText(javaSource, "text/x-java-source");

      const structural = chunks.filter((c) => c.types.includes("structural"));
      expect(structural.map((c) => [c.section.path.join("."), c.content])).toEqual([
        ["Inventory.Kind", ""],
        ["Inventory.Entry", ""],
        ["Inventory.Visitor", ""],
      ]);
      expect(structural.every((c) => c.types.includes("code"))).toBe(true);
    });

    it("keeps the one-line Javadoc of a nested type in a chunk that search can find", async () => {
      const source = `public class Outer {
  /** Builder for Outer instances with retry support. */
  public static final class Builder {
    private int retries = 3;

    public Builder retries(int r) { this.retries = r; return this; }
  }
}
`;

      const chunks = await splitter.splitText(source, "text/x-java-source");

      const javadoc = chunks.find((c) => c.content.includes("retry support"));
      expect(javadoc?.section.path).toEqual(["Outer", "Builder"]);
      expect(javadoc?.types).toEqual(["code"]);
    });

    it("keeps a field on the first line of a nested type in a chunk that search can find", async () => {
      const source = `class Outer {
  static class Inner { static final int LIMIT = 10;
    void run() {}
  }
}
`;

      const chunks = await splitter.splitText(source, "text/x-java-source");

      const limit = chunks.find((c) => c.content.includes("LIMIT"));
      expect(limit?.section.path).toEqual(["Outer", "Inner"]);
      expect(limit?.types).toEqual(["code"]);
    });

    it("keeps a nested type on one line in a chunk that search can find", async () => {
      const code =
        "class Outer {\n  record Pair(int left, int right) {}\n  void run() {}\n}\n";

      const chunks = await splitter.splitText(code, "text/x-java-source");

      const pair = chunks.find((c) => c.content.includes("record Pair"));
      expect(pair?.section.path).toEqual(["Outer", "Pair"]);
      expect(pair?.types).toEqual(["code"]);
    });

    it("keeps the Javadoc, fields and constants of types in chunks that are not structural", async () => {
      const source = `/**
 * Connection settings.
 */
public class Settings {
  /** The default timeout in milliseconds. */
  public static final int DEFAULT_TIMEOUT = 5000;

  /** Name of the profile in use. */
  private String profile = "default";

  public String profile() {
    return profile;
  }

  /**
   * Retry policy.
   */
  static class Retry {
    /** How often to retry. */
    int attempts = 3;

    void reset() {
      attempts = 3;
    }
  }
}
`;

      const chunks = await splitter.splitText(source, "text/x-java-source");

      const searchable = chunks.filter((c) => !c.types.includes("structural"));
      for (const text of [
        "Connection settings.",
        "The default timeout in milliseconds.",
        "DEFAULT_TIMEOUT = 5000",
        "Name of the profile in use.",
        "Retry policy.",
        "static class Retry",
        "How often to retry.",
        "int attempts = 3;",
      ]) {
        expect
          .soft(
            searchable.some((c) => c.content.includes(text)),
            text,
          )
          .toBe(true);
      }
      expect(chunks.map((c) => c.content).join("")).toBe(source);
    });

    it("keeps the path of a nested type's chunks, anchor included", async () => {
      const source = `class Outer {
  /**
   * Nested.
   */
  static class Inner {
    int count;

    void run() {}
  }
}
`;

      const chunks = await splitter.splitText(source, "text/x-java-source");

      expect(
        chunks.map((c) => [c.section.path.join("."), c.types.includes("structural")]),
      ).toEqual([
        ["Outer", false],
        ["Outer.Inner", true],
        ["Outer.Inner", false],
        ["Outer.Inner.run", false],
        ["Outer.Inner", false],
        ["Outer", false],
      ]);
    });

    it("reconstructs the file from its chunks and keeps every chunk within the max size", async () => {
      const chunks = await splitter.splitText(javaSource, "text/x-java-source");

      expect(chunks.map((c) => c.content).join("")).toBe(javaSource);
      for (const chunk of chunks) {
        expect.soft(chunk.content.length).toBeLessThanOrEqual(mockConfig.maxChunkSize);
      }
    });

    it("splits a method longer than the max size and keeps the pieces in the method's path", async () => {
      const statements = Array.from(
        { length: 80 },
        (_, i) => `    total += compute(${i}, "step ${i}");`,
      );
      const source = [
        "class Batch {",
        "  long run() {",
        "    long total = 0;",
        ...statements,
        "    return total;",
        "  }",
        "}",
        "",
      ].join("\n");

      const chunks = await splitter.splitText(source, "text/x-java-source");

      const runChunks = chunks.filter((c) => c.section.path.join(".") === "Batch.run");
      expect(source.length).toBeGreaterThan(mockConfig.maxChunkSize);
      expect(runChunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect.soft(chunk.content.length).toBeLessThanOrEqual(mockConfig.maxChunkSize);
      }
      expect(chunks.map((c) => c.content).join("")).toBe(source);
    });

    it("uses the declarations around a syntax error", async () => {
      const source = [
        "class Broken {",
        "  void ok() {}",
        "  void bad( {",
        "    int x = ;",
        "  }",
        "}",
        "",
      ].join("\n");

      const chunks = await splitter.splitText(source, "text/x-java-source");

      expect(chunks.map((c) => c.content).join("")).toBe(source);
      expect(chunks.some((c) => c.section.path.join(".") === "Broken.ok")).toBe(true);
    });
  });
});
