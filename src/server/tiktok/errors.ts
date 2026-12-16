import { PermanentError, RetryableError } from "@/lib/errors";

export class TikTokApiError extends RetryableError {
  constructor(message: string, public code: number | null, public httpStatus: number | null, public requestId?: string) {
    super(message);
    this.name = "TikTokApiError";
  }
}
export class TikTokPermissionError extends PermanentError {
  constructor(message: string, public code: number | null) {
    super(message);
    this.name = "TikTokPermissionError";
  }
}
export class TikTokTokenExpiredError extends RetryableError {
  constructor(message = "TikTok access token expired") {
    super(message, 5_000);
    this.name = "TikTokTokenExpiredError";
  }
}
/** A business-rule rejection (e.g. package already shipped). Not retried blindly. */
export class TikTokBusinessError extends PermanentError {
  constructor(message: string, public code: number | null) {
    super(message);
    this.name = "TikTokBusinessError";
  }
}
