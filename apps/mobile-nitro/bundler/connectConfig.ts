import { loadRepoEnv } from "../../../scripts/lib/public-config.ts";

interface BuildOptions {
  readonly transform?: { readonly define?: Readonly<Record<string, string>> };
}

/** Our own T3 Connect, named as for apps/mobile, or null: Moorage Next never uses T3 Code's. */
function readConnect() {
  const env = loadRepoEnv();
  const clerkPublishableKey = env.T3CODE_CLERK_PUBLISHABLE_KEY;
  const jwtTemplate = env.T3CODE_CLERK_JWT_TEMPLATE;
  const relayUrl = env.T3CODE_RELAY_URL;
  return clerkPublishableKey && jwtTemplate && relayUrl
    ? { clerkPublishableKey, jwtTemplate, relayUrl }
    : null;
}

/** Puts the T3 Connect this build may use into `T3_CONNECT`. */
export default function connectConfig() {
  return {
    name: "moorage-next-connect-config",
    options(options: BuildOptions) {
      return {
        ...options,
        transform: {
          ...options.transform,
          define: { ...options.transform?.define, T3_CONNECT: JSON.stringify(readConnect()) },
        },
      };
    },
  };
}
