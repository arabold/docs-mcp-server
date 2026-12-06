import type { IPipeline } from "../pipeline/trpc/interfaces";
import type { PipelineJobStatus } from "../pipeline/types";
import type { VersionStatus } from "../store/types";
import { ToolError, ValidationError } from "./errors";

/**
 * Input parameters for the GetJobInfoTool.
 */
export interface GetJobInfoInput {
  /** The ID of the job to retrieve info for. */
  jobId: string;
}

/**
 * Simplified information about a pipeline job for external use.
 */
export interface JobInfo {
  id: string;
  library: string;
  version: string | null;
  status: PipelineJobStatus; // Pipeline status (for compatibility)
  dbStatus?: VersionStatus; // Database status (enhanced)
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  /** Set when the job completed without storing searchable content, saying why. */
  warning: string | null;
  // Progress information from database
  progress?: {
    pages: number;
    /** Pages that produced stored content. Null for jobs predating this counter. */
    pagesIndexed: number | null;
    totalPages: number;
    totalDiscovered: number;
  };
  // Additional database fields
  updatedAt?: string;
  errorMessage?: string; // Database error message
}

/**
 * Response structure for the GetJobInfoTool.
 */
export interface GetJobInfoToolResponse {
  job: JobInfo;
}

/**
 * Tool for retrieving simplified information about a specific pipeline job.
 */
export class GetJobInfoTool {
  private pipeline: IPipeline;

  /**
   * Creates an instance of GetJobInfoTool.
   * @param pipeline The pipeline instance.
   */
  constructor(pipeline: IPipeline) {
    this.pipeline = pipeline;
  }

  /**
   * Executes the tool to retrieve simplified info for a specific job using enhanced PipelineJob interface.
   * @param input - The input parameters, containing the jobId.
   * @returns A promise that resolves with the simplified job info.
   * @throws {ValidationError} If the jobId is invalid.
   * @throws {ToolError} If the job is not found.
   */
  async execute(input: GetJobInfoInput): Promise<GetJobInfoToolResponse> {
    // Validate input
    if (!input.jobId || typeof input.jobId !== "string" || input.jobId.trim() === "") {
      throw new ValidationError(
        "Job ID is required and must be a non-empty string.",
        this.constructor.name,
      );
    }

    const job = await this.pipeline.getJob(input.jobId);

    if (!job) {
      throw new ToolError(`Job with ID ${input.jobId} not found.`, this.constructor.name);
    }

    // Transform the job into a simplified object using enhanced PipelineJob interface
    const jobInfo: JobInfo = {
      id: job.id,
      library: job.library,
      version: job.version,
      status: job.status,
      dbStatus: job.versionStatus,
      createdAt: job.createdAt.toISOString(),
      startedAt: job.startedAt?.toISOString() ?? null,
      finishedAt: job.finishedAt?.toISOString() ?? null,
      error: job.error?.message ?? null,
      warning: job.warning ?? null,
      progress:
        job.progressMaxPages && job.progressMaxPages > 0
          ? {
              pages: job.progressPages || 0,
              pagesIndexed:
                job.progress?.pagesIndexed ?? job.progressPagesIndexed ?? null,
              totalPages: job.progressMaxPages,
              totalDiscovered: job.progress?.totalDiscovered || job.progressMaxPages,
            }
          : undefined,
      updatedAt: job.updatedAt?.toISOString(),
      errorMessage: job.errorMessage ?? undefined,
    };

    return { job: jobInfo };
  }
}
