export class DomainValidationError extends Error {
  readonly statusCode = 400 as const;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DomainValidationError';
    this.code = code;
    this.details = details;
  }
}

export class DomainNotFoundError extends Error {
  readonly statusCode = 404 as const;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DomainNotFoundError';
    this.code = code;
    this.details = details;
  }
}

export class DomainConflictError extends Error {
  readonly statusCode = 409 as const;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DomainConflictError';
    this.code = code;
    this.details = details;
  }
}
