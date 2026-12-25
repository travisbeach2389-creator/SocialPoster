/** Something the person can fix in the form. */
export class ValidationError extends Error {}
/** The person needs to sign in to a service, or sign in again. */
export class NotConnectedError extends Error {}
/** A service refused a request and said why. */
export class ServiceError extends Error {}
