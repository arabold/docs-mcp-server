/**
 * Telemetry utilities for privacy-first analytics.
 *
 * This module provides comprehensive telemetry functionality including:
 * - Telemetry tracking with PostHog integration and installation ID
 * - Global context management for application-level properties
 * - Data sanitization for privacy protection
 * - Configuration management with opt-out controls
 */

export type * from "./eventTypes";
export { TelemetryEvent } from "./eventTypes";
export * from "./sanitizer";
// Configuration and privacy
export {
  generateInstallationId,
  shouldEnableTelemetry,
  TelemetryConfig,
} from "./TelemetryConfig";
// Core telemetry and tracking
export { initTelemetry, telemetry } from "./telemetry";
