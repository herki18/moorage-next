/** Set by bundler/connectConfig.ts. Null in a build without a T3 Connect of ours. */
declare const T3_CONNECT: {
  readonly clerkPublishableKey: string;
  readonly jwtTemplate: string;
  readonly relayUrl: string;
} | null;
