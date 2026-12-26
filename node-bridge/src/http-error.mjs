/** A failure with a status the client should see. Anything else becomes a plain 500. */
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
