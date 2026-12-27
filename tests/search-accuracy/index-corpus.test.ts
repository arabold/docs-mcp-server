import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/utils/config";
import { benchmarkConfig } from "./index-corpus";

describe("benchmarkConfig", () => {
  it("keeps hidden paths and symlinks out of the index whatever the user configures", () => {
    const loaded = loadConfig();
    loaded.scraper.security.fileAccess.includeHidden = true;
    loaded.scraper.security.fileAccess.followSymlinks = true;

    const config = benchmarkConfig(loaded, "store", "corpus");

    expect(config.scraper.security.fileAccess.includeHidden).toBe(false);
    expect(config.scraper.security.fileAccess.followSymlinks).toBe(false);
    expect(loaded.scraper.security.fileAccess.includeHidden).toBe(true);
  });
});
