import type { ProgressCallback } from "../../types";
import type { AppConfig } from "../../utils/config";
import type {
  ScraperOptions,
  ScraperProgressEvent,
  ScraperStrategy,
  ScrapeSummary,
} from "../types";
import { WebScraperStrategy } from "./WebScraperStrategy";

export class PyPiScraperStrategy implements ScraperStrategy {
  private defaultStrategy: WebScraperStrategy;

  constructor(config: AppConfig) {
    this.defaultStrategy = new WebScraperStrategy(config, {
      urlNormalizerOptions: {
        removeHash: true,
        removeTrailingSlash: true,
        removeQuery: true, // Enable removeQuery for PyPI packages
      },
    });
  }

  async scrape(
    options: ScraperOptions,
    progressCallback: ProgressCallback<ScraperProgressEvent>,
    signal?: AbortSignal,
  ): Promise<ScrapeSummary> {
    // Use default strategy with our configuration, passing the signal
    return this.defaultStrategy.scrape(options, progressCallback, signal);
  }

  /**
   * Cleanup resources used by this strategy.
   */
  async cleanup(): Promise<void> {
    await this.defaultStrategy.cleanup();
  }
}
