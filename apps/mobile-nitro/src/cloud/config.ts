// Moorage Next only uses a T3 Connect of its own, which bundler/connectConfig.ts puts in. T3 Code
// has its production values here. Tests run without the bundler.
const connect = typeof T3_CONNECT === "undefined" ? null : T3_CONNECT;

/** Without it the app asks no sign-in service and no relay, and offers neither. */
export const HAS_CONNECT = connect !== null;
export const CLERK_PUBLISHABLE_KEY = connect?.clerkPublishableKey ?? "";
export const CLERK_RELAY_JWT_TEMPLATE = connect?.jwtTemplate ?? "";
/** Empty turns the relay client off. */
export const RELAY_URL = connect?.relayUrl ?? "";
