import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  describeEmbeddingRequestOptions,
  embeddingIdentity,
  resolveEmbeddingRequestOptions,
} from "./EmbeddingRequestOptions";

describe("embeddingIdentity", () => {
  const SPLIT = {
    documentRequestParams: { input_type: "search_document" },
    queryRequestParams: { input_type: "search_query" },
  };

  it("is the model specification when every option has its default", () => {
    expect(embeddingIdentity("openai:cohere-embed-v4")).toBe("openai:cohere-embed-v4");
    expect(
      embeddingIdentity("openai:cohere-embed-v4", {
        documentRequestParams: {},
        queryRequestParams: {},
      }),
    ).toBe("openai:cohere-embed-v4");
  });

  it("names each option that differs from its default", () => {
    expect(embeddingIdentity("openai:cohere-embed-v4", SPLIT)).toBe(
      'openai:cohere-embed-v4 [documentRequestParams={"input_type":"search_document"}]',
    );
  });

  it("gives equal options the same identity whatever the order of their keys", () => {
    const a = embeddingIdentity("openai:m", {
      queryRequestParams: { input_type: "q", truncate: "END" },
    });
    const b = embeddingIdentity("openai:m", {
      queryRequestParams: { truncate: "END", input_type: "q" },
    });

    expect(a).toBe(b);
  });

  it("gives different options different identities", () => {
    const identities = [
      embeddingIdentity("openai:m"),
      embeddingIdentity("openai:m", { documentRequestParams: { a: 1 } }),
      embeddingIdentity("openai:m", { documentRequestParams: { b: 2 } }),
    ];

    expect(new Set(identities).size).toBe(identities.length);
  });

  it("is the model specification for a provider that ignores the options", () => {
    expect(embeddingIdentity("aws:amazon.titan-embed-text-v2:0", SPLIT)).toBe(
      "aws:amazon.titan-embed-text-v2:0",
    );
  });
});

describe("resolveEmbeddingRequestOptions", () => {
  it("applies the defaults for the settings that are missing", () => {
    expect(resolveEmbeddingRequestOptions("openai:m", {})).toEqual({
      documentRequestParams: {},
      queryRequestParams: {},
    });
    expect(describeEmbeddingRequestOptions(resolveEmbeddingRequestOptions("m"))).toBe("");
  });
});

describe("canonicalJson", () => {
  it("sorts the keys of nested objects and keeps the order of arrays", () => {
    expect(canonicalJson({ b: { d: 1, c: [2, 1] }, a: null })).toBe(
      '{"a":null,"b":{"c":[2,1],"d":1}}',
    );
  });
});
