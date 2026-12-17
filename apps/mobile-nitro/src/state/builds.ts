import { createBuildsEnvironmentAtoms } from "@t3tools/client-runtime/state/builds";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const buildsEnvironment = createBuildsEnvironmentAtoms(connectionAtomRuntime);
