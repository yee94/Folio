export type DirectoryAdapterErrorCode =
  | "ADAPTER_CLOSED"
  | "INVALID_KEY"
  | "PATH_TRAVERSAL"
  | "UNSELECTED_PATH"
  | "SYMLINK_FORBIDDEN"
  | "PATH_CONFLICT"
  | "CASE_COLLISION"
  | "ROOT_UNAVAILABLE"
  | "SCAN_IO_ERROR"
  | "INVALID_UTF8"
  | "APPLY_IO_ERROR"
  | "RECOVERY_ERROR"
  | "RECOVERY_NOT_FOUND";

export class DirectoryAdapterError extends Error {
  readonly code: DirectoryAdapterErrorCode;
  readonly key?: string;

  constructor(
    code: DirectoryAdapterErrorCode,
    message: string,
    options?: { key?: string; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "DirectoryAdapterError";
    this.code = code;
    this.key = options?.key;
  }
}
