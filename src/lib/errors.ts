/** Error taxonomy used by the job runner to decide retry vs dead-letter vs park. */
export class RetryableError extends Error {
  constructor(message: string, public retryAfterMs?: number) {
    super(message);
    this.name = "RetryableError";
  }
}
export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentError";
  }
}
/** Automation is paused or awaiting approval: reschedule without consuming an attempt. */
export class ParkedError extends Error {
  constructor(message: string, public resumeAfterMs = 5 * 60_000) {
    super(message);
    this.name = "ParkedError";
  }
}
export class ForbiddenError extends Error {
  constructor(message = "Forbidden") {
    super(message);
    this.name = "ForbiddenError";
  }
}
export class TimeoutError extends RetryableError {
  constructor(message = "Request timed out") {
    super(message);
    this.name = "TimeoutError";
  }
}
/** The request was definitely NOT processed (HTTP 429). Safe to retry later. */
export class RateLimitedError extends RetryableError {
  constructor(message: string, retryAfterMs = 60_000) {
    super(message, retryAfterMs);
    this.name = "RateLimitedError";
  }
}
