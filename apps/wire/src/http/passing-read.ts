/**
 * A read that gave no result this time although nothing is damaged: somebody changed its source
 * while it was read, or our own time limit ended it. The same request can succeed, so the caller
 * is told to wait and repeat (storage-failure.ts). Every other error of a reader means damage.
 */
export class PassingReadError extends Error {
  constructor(code: string) {
    super(code);
    this.name = "PassingReadError";
  }
}
