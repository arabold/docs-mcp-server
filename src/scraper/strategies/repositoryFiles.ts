import { MimeTypeUtils } from "../../utils/mimeTypeUtils";
import { escapeFilePath } from "../../utils/url";

/** Text-based file extensions recognized for git repository scraping. */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  // Markup
  ".md",
  ".markdown",
  ".mdx",
  ".gfm",
  ".mkd",
  ".mkdn",
  ".mkdown",
  ".mdown",
  ".mdwn",
  ".ronn",
  ".txt",
  ".rst",
  ".adoc",
  ".asciidoc",
  ".textile",
  ".org",
  ".pod",
  ".rdoc",
  ".wiki",
  ".rmd",
  // Web
  ".html",
  ".htm",
  ".xml",
  ".xsl",
  ".xslt",
  ".xsd",
  ".dtd",
  ".wsdl",
  ".xhtml",
  // Stylesheets
  ".css",
  ".scss",
  ".sass",
  ".less",
  // JavaScript/TypeScript
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  // Python
  ".py",
  ".pyw",
  ".pyi",
  ".pyx",
  ".pxd",
  // JVM
  ".java",
  ".kt",
  ".kts",
  ".scala",
  ".groovy",
  ".gradle",
  // .NET
  ".cs",
  // Systems
  ".c",
  ".cpp",
  ".cc",
  ".cxx",
  ".h",
  ".hpp",
  ".hxx",
  ".go",
  ".rs",
  ".zig",
  ".nim",
  ".v",
  ".cr",
  // Apple/Mobile
  ".swift",
  ".dart",
  ".m",
  ".mm",
  // Scripting
  ".rb",
  ".rake",
  ".php",
  ".lua",
  ".pl",
  ".pm",
  ".r",
  // Functional
  ".hs",
  ".lhs",
  ".elm",
  ".erl",
  ".ex",
  ".exs",
  ".clj",
  ".cljs",
  ".cljc",
  ".jl",
  // Web3
  ".sol",
  ".move",
  ".cairo",
  // Web Frameworks
  ".vue",
  ".svelte",
  ".astro",
  // Shell
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".ps1",
  ".bat",
  ".cmd",
  // Data
  ".json",
  ".yaml",
  ".yml",
  ".csv",
  ".tsv",
  ".sql",
  ".graphql",
  ".gql",
  // Config
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".properties",
  ".env",
  ".gitignore",
  ".dockerignore",
  ".gitattributes",
  ".editorconfig",
  // Build Systems
  ".pom",
  ".sbt",
  ".maven",
  ".cmake",
  ".make",
  ".dockerfile",
  ".containerfile",
  ".makefile",
  ".bazel",
  ".bzl",
  ".buck",
  // IaC
  ".tf",
  ".tfvars",
  ".hcl",
  // Package managers
  ".mod",
  ".sum",
  // Schema/API
  ".proto",
  ".prisma",
  ".thrift",
  ".avro",
  // TeX
  ".tex",
  ".latex",
  // Other
  ".log",
]);

/** Document extensions supported by DocumentPipeline. */
const DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
  ".ipynb",
  ".doc",
  ".xls",
  ".ppt",
  ".odt",
  ".ods",
  ".odp",
  ".rtf",
  ".epub",
  ".fb2",
]);

/** Well-known filenames (case-insensitive) that are typically text-based. */
const COMMON_TEXT_FILES: readonly string[] = [
  "readme",
  "license",
  "changelog",
  "contributing",
  "authors",
  "maintainers",
  "dockerfile",
  "makefile",
  "rakefile",
  "gemfile",
  "podfile",
  "cartfile",
  "brewfile",
  "procfile",
  "vagrantfile",
  "gulpfile",
  "gruntfile",
  ".prettierrc",
  ".eslintrc",
  ".babelrc",
  ".nvmrc",
  ".npmrc",
];

/**
 * Tells whether a repository file is a type the scrapers of git hosts can index.
 *
 * A file qualifies by a known text or document extension, by a compound name
 * such as `.env.local`, by a well-known file name such as `README`, or by an
 * extension whose MIME type is `text/*`. Include and exclude patterns are not
 * applied here.
 *
 * @param filePath The file's path in the repository.
 * @returns True when the file should be fetched and indexed.
 */
export function isIndexableRepositoryFile(filePath: string): boolean {
  const pathLower = filePath.toLowerCase();

  // Extract extension for Set-based lookup
  const lastDot = pathLower.lastIndexOf(".");
  const ext = lastDot !== -1 ? pathLower.slice(lastDot) : "";

  const hasTextExtension = ext !== "" && TEXT_EXTENSIONS.has(ext);
  const hasDocumentExtension = ext !== "" && DOCUMENT_EXTENSIONS.has(ext);
  const hasCompoundExtension =
    pathLower.includes(".env.") ||
    pathLower.endsWith(".env") ||
    pathLower.includes(".config.") ||
    pathLower.includes(".lock");

  const fileName = filePath.split("/").pop() || "";
  const fileNameLower = fileName.toLowerCase();

  const isCommonTextFile = COMMON_TEXT_FILES.some(
    (name) => fileNameLower === name || fileNameLower.startsWith(`${name}.`),
  );

  // Known text files, else any extension whose MIME type is text/*.
  return (
    hasTextExtension ||
    hasDocumentExtension ||
    hasCompoundExtension ||
    isCommonTextFile ||
    MimeTypeUtils.detectMimeTypeFromPath(escapeFilePath(filePath))?.startsWith(
      "text/",
    ) === true
  );
}
