import type { McpServerTransport, McpServerVariable } from "@t3tools/contracts/agentTools";

/** The key of a registered OAuth client. No variable or header has a colon in its name. */
export const CLIENT_SECRET = "oauth:clientSecret";

const REFERENCE = /\$\{/;

/** The transport with `keyOf` asked for every key it names, by the variable's name. */
function mapKeys(
  transport: McpServerTransport,
  keyOf: (variable: string) => string,
): McpServerTransport {
  const mapped = (variable: McpServerVariable): McpServerVariable =>
    variable.sensitive
      ? { name: variable.name, value: keyOf(variable.name), sensitive: true }
      : { name: variable.name, value: variable.value, sensitive: false };
  if (transport.type === "stdio")
    return {
      type: "stdio",
      command: transport.command,
      args: transport.args,
      env: transport.env.map(mapped),
    };
  const { oauth } = transport;
  const secret = oauth?.clientSecret;
  return {
    type: "http",
    url: transport.url,
    headers: transport.headers.map(mapped),
    ...(oauth === undefined
      ? {}
      : {
          oauth: {
            clientId: oauth.clientId,
            ...(oauth.issuer === undefined ? {} : { issuer: oauth.issuer }),
            ...(oauth.tokenEndpoint === undefined ? {} : { tokenEndpoint: oauth.tokenEndpoint }),
            ...(secret === undefined
              ? {}
              : {
                  // A client secret is a key also where nobody marked it, unless it only names one.
                  clientSecret:
                    !secret.sensitive && REFERENCE.test(secret.value)
                      ? { value: secret.value, sensitive: false }
                      : { value: keyOf(CLIENT_SECRET), sensitive: true },
                }),
          },
        }),
  };
}

/** What may be stored with Products and compared: every key's name, and no key. */
export const withoutKeys = (transport: McpServerTransport): McpServerTransport =>
  mapKeys(transport, () => "");

export const withKeys = (
  transport: McpServerTransport,
  keys: ReadonlyMap<string, string>,
): McpServerTransport => mapKeys(transport, (variable) => keys.get(variable) ?? "");

export function keyNames(transport: McpServerTransport): ReadonlyArray<string> {
  const names: Array<string> = [];
  mapKeys(transport, (variable) => {
    names.push(variable);
    return "";
  });
  return names;
}

/** The keys a transport holds, by their variable's name. An empty one is not held. */
export function keysIn(transport: McpServerTransport): ReadonlyMap<string, string> {
  const keys = new Map<string, string>();
  const variables = transport.type === "stdio" ? transport.env : transport.headers;
  for (const { name, value, sensitive } of variables)
    if (sensitive && value !== "") keys.set(name, value);
  if (transport.type === "http") {
    const secret = transport.oauth?.clientSecret;
    if (secret !== undefined && secret.sensitive && secret.value !== "")
      keys.set(CLIENT_SECRET, secret.value);
  }
  return keys;
}

/** The same text for the same server, whatever keys it holds. */
export const transportDigest = (transport: McpServerTransport): string =>
  JSON.stringify(withoutKeys(transport));
