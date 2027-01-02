import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  PositiveInt,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { type RepositoryIdentity, repositoryGroupingKeyOf } from "./environment.ts";

export const MOORAGE_PRODUCTS_WS_METHODS = {
  moorageProductsList: "moorage.products.list",
  moorageProductsSubscribe: "moorage.products.subscribe",
  moorageProductsAddProduct: "moorage.products.addProduct",
  moorageProductsChangeProduct: "moorage.products.changeProduct",
  moorageProductsRemoveProduct: "moorage.products.removeProduct",
  moorageProductsAddProject: "moorage.products.addProject",
  moorageProductsChangeProject: "moorage.products.changeProject",
  moorageProductsRemoveProject: "moorage.products.removeProject",
  moorageProductsClaimDefaultCheckout: "moorage.products.claimDefaultCheckout",
  moorageProductsChooseDefaultCheckout: "moorage.products.chooseDefaultCheckout",
  moorageProductsForgetCheckout: "moorage.products.forgetCheckout",
  moorageProductsBringBackCheckout: "moorage.products.bringBackCheckout",
} as const;

/** Made from the name when it is added, and kept when it is renamed. */
export const MoorageProductSlug = TrimmedNonEmptyString.check(Schema.isMaxLength(120));

/** Empty is let through, so the server can say what is missing. */
const Name = TrimmedString.check(Schema.isMaxLength(120));
const Area = TrimmedNonEmptyString.check(Schema.isMaxLength(120));
const Areas = Schema.Array(Area).check(Schema.isMaxLength(100));
const Repository = TrimmedString.check(Schema.isMaxLength(512));
const Branch = TrimmedString.check(Schema.isMaxLength(255));
const Command = TrimmedString.check(Schema.isMaxLength(4000));

/** The checkout of a Project that new threads on one computer start in. */
export const MoorageDefaultCheckout = Schema.Struct({
  environmentId: EnvironmentId,
  /** The T3 Code project that is the checkout on that computer. */
  projectId: ProjectId,
  /** Its folder there. */
  workspaceRoot: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
});
export type MoorageDefaultCheckout = typeof MoorageDefaultCheckout.Type;

/** A T3 Code project on one computer that is a checkout of a Project. */
export const MoorageCheckoutRef = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
});
export type MoorageCheckoutRef = typeof MoorageCheckoutRef.Type;

/**
 * Whether a folder T3 Code knows is a checkout of the repository `key`, with `spelling` writing a
 * key as its host's one spelling. Every app and the server decide it here. A fork's checkout
 * belongs to the fork (`origin`), where its branches are pushed, and not to the repository it was
 * forked from (`upstream`). T3 Code groups its thread list by the same key.
 */
export function isMoorageCheckoutOf(
  key: string | null,
  folder: {
    readonly isScratch?: boolean | undefined;
    readonly repositoryIdentity?:
      | Pick<RepositoryIdentity, "canonicalKey" | "origin">
      | null
      | undefined;
  },
  spelling: (key: string) => string,
): boolean {
  const identity = folder.repositoryIdentity;
  return (
    key !== null &&
    !folder.isScratch &&
    identity != null &&
    spelling(repositoryGroupingKeyOf(identity)) === key
  );
}

/** Whether a person took the folder off the Project. */
export function isForgottenMoorageCheckout(
  project: { readonly forgottenCheckouts?: ReadonlyArray<MoorageCheckoutRef> | undefined },
  folder: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
): boolean {
  return (project.forgottenCheckouts ?? []).some(
    (entry) => entry.environmentId === folder.environmentId && entry.projectId === folder.projectId,
  );
}

export const MoorageProject = Schema.Struct({
  slug: MoorageProductSlug,
  name: Schema.String,
  /** The slug of its Product. */
  product: MoorageProductSlug,
  /** As the person wrote it, without `https://` or `.git`: `github.com/owner/name`. */
  repository: Schema.String,
  branch: Schema.String,
  setup: Schema.String,
  checks: Schema.String,
  /** At most one per computer. Older servers omit it. */
  defaultCheckouts: Schema.optionalKey(Schema.Array(MoorageDefaultCheckout)),
  /**
   * Checkouts the person took off the Project. They stay on disk with their threads, but no longer
   * count as the Project's. Older servers omit it.
   */
  forgottenCheckouts: Schema.optionalKey(Schema.Array(MoorageCheckoutRef)),
  /**
   * Computers where the person chose no default, by forgetting the one they had. A found checkout
   * does not become the default there; choosing one or making a new checkout does. Older servers
   * omit it.
   */
  noDefaultOn: Schema.optionalKey(Schema.Array(EnvironmentId)),
  /** Send it back with a change, so a change made meanwhile is not overwritten. */
  revision: PositiveInt,
});
export type MoorageProject = typeof MoorageProject.Type;

export const MoorageProduct = Schema.Struct({
  slug: MoorageProductSlug,
  name: Schema.String,
  areas: Schema.Array(Schema.String),
  /** In the order they were added. */
  projects: Schema.Array(MoorageProject),
  revision: PositiveInt,
});
export type MoorageProduct = typeof MoorageProduct.Type;

export const MoorageProductsListInput = Schema.Struct({});

export const MoorageProductsList = Schema.Struct({
  /** In the order they were added. */
  products: Schema.Array(MoorageProduct),
  /** The list's state this was read from, to compare with a change that arrives later. */
  revision: NonNegativeInt,
});
export type MoorageProductsList = typeof MoorageProductsList.Type;

export const MoorageProductsSubscribeInput = Schema.Struct({});

/** Sent once on subscribing and after each change; the app then reads the list again. */
export const MoorageProductsChange = Schema.Struct({ revision: NonNegativeInt });
export type MoorageProductsChange = typeof MoorageProductsChange.Type;

export const MoorageAddProductInput = Schema.Struct({
  name: Name,
  areas: Schema.optionalKey(Areas),
});
export type MoorageAddProductInput = typeof MoorageAddProductInput.Type;

export const MoorageChangeProductInput = Schema.Struct({
  slug: MoorageProductSlug,
  /** The `revision` the change was made from. */
  expectedRevision: PositiveInt,
  name: Schema.optionalKey(Name),
  areas: Schema.optionalKey(Areas),
});
export type MoorageChangeProductInput = typeof MoorageChangeProductInput.Type;

export const MoorageRemoveInput = Schema.Struct({
  slug: MoorageProductSlug,
  expectedRevision: PositiveInt,
});
export type MoorageRemoveInput = typeof MoorageRemoveInput.Type;

export const MoorageAddProjectInput = Schema.Struct({
  product: MoorageProductSlug,
  repository: Repository,
  /** Defaults to the repository's name. */
  name: Schema.optionalKey(Name),
  /** Defaults to `main`. */
  branch: Schema.optionalKey(Branch),
  setup: Schema.optionalKey(Command),
  checks: Schema.optionalKey(Command),
});
export type MoorageAddProjectInput = typeof MoorageAddProjectInput.Type;

export const MoorageChangeProjectInput = Schema.Struct({
  slug: MoorageProductSlug,
  expectedRevision: PositiveInt,
  name: Schema.optionalKey(Name),
  /** Moves it to another Product. */
  product: Schema.optionalKey(MoorageProductSlug),
  repository: Schema.optionalKey(Repository),
  branch: Schema.optionalKey(Branch),
  setup: Schema.optionalKey(Command),
  checks: Schema.optionalKey(Command),
});
export type MoorageChangeProjectInput = typeof MoorageChangeProjectInput.Type;

/** Makes the checkout its computer's default for the Project, unless that computer has one. */
export const MoorageClaimDefaultCheckoutInput = Schema.Struct({
  project: MoorageProductSlug,
  checkout: MoorageDefaultCheckout,
  /** The computer's default to replace: a T3 Code project that no longer exists there. */
  replaces: Schema.optionalKey(ProjectId),
  /** A checkout just made there, by a clone or Use it, which also ends a choice of no default. */
  made: Schema.optionalKey(Schema.Literal(true)),
});
export type MoorageClaimDefaultCheckoutInput = typeof MoorageClaimDefaultCheckoutInput.Type;

/** Makes the checkout its computer's default for the Project, whatever that computer had. */
export const MoorageChooseDefaultCheckoutInput = Schema.Struct({
  project: MoorageProductSlug,
  checkout: MoorageDefaultCheckout,
});
export type MoorageChooseDefaultCheckoutInput = typeof MoorageChooseDefaultCheckoutInput.Type;

/** Forgets a checkout, or brings a forgotten one back. Its folder and threads are never touched. */
export const MoorageCheckoutInput = Schema.Struct({
  project: MoorageProductSlug,
  checkout: MoorageCheckoutRef,
});
export type MoorageCheckoutInput = typeof MoorageCheckoutInput.Type;

const Kind = Schema.Literals(["product", "project"]);

export class MoorageProductNotFoundError extends Schema.TaggedError<MoorageProductNotFoundError>()(
  "MoorageProductNotFoundError",
  { kind: Kind, slug: MoorageProductSlug },
) {
  override get message(): string {
    return `This ${this.kind} was removed somewhere else.`;
  }
}

export class MoorageProductChangedError extends Schema.TaggedError<MoorageProductChangedError>()(
  "MoorageProductChangedError",
  { kind: Kind, slug: MoorageProductSlug },
) {
  override get message(): string {
    return `This ${this.kind} was changed somewhere else meanwhile, so yours is not saved.`;
  }
}

export class MoorageProductRejectedError extends Schema.TaggedError<MoorageProductRejectedError>()(
  "MoorageProductRejectedError",
  {
    reason: Schema.Literals([
      "name-empty",
      "name-taken",
      "repository-invalid",
      "repository-taken",
      "branch-empty",
    ]),
    kind: Kind,
    /** The name asked for, or the Product and Project that already have the repository. */
    taken: Schema.optionalKey(Schema.String),
    holder: Schema.optionalKey(Schema.Struct({ product: Schema.String, project: Schema.String })),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "name-empty":
        return `Give the ${this.kind} a name.`;
      case "name-taken":
        return `There is already a product called ${this.taken ?? "that"}.`;
      case "repository-invalid":
        return "Write it like github.com/owner/repository.";
      case "repository-taken":
        return this.holder === undefined
          ? "Another project already has this repository."
          : `The product ${this.holder.product} already has this repository, as ${this.holder.project}.`;
      case "branch-empty":
        return "Name a branch, such as main.";
    }
  }
}

/** What a change is told while the main server's lists are copied to another computer. */
export const mainServerMovingMessage = (to: string) =>
  `The main server is being moved to ${to}, so Products, Work Items, skills and instructions can't be changed for a few minutes. Nothing was saved. Try again then.`;

/** The server runs, but does not keep Products, or their storage did not open or answer. */
export class MoorageProductsUnavailableError extends Schema.TaggedError<MoorageProductsUnavailableError>()(
  "MoorageProductsUnavailableError",
  {
    operation: Schema.Literals(["elsewhere", "open", "read", "write"]),
    /** Set while the lists move: what the computer they go to is called. Older servers omit it. */
    movingTo: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.movingTo !== undefined) return mainServerMovingMessage(this.movingTo);
    switch (this.operation) {
      case "elsewhere":
        return "This server does not keep Products.";
      case "open":
        return "This server could not open its Products storage.";
      case "read":
        return "The Products storage could not be read.";
      case "write":
        return "The Products storage did not keep the change.";
    }
  }
}

const readError = Schema.Union([MoorageProductsUnavailableError, EnvironmentAuthorizationError]);
const changeError = Schema.Union([
  MoorageProductNotFoundError,
  MoorageProductChangedError,
  MoorageProductRejectedError,
  MoorageProductsUnavailableError,
  EnvironmentAuthorizationError,
]);

export const MoorageProductsRpcs = [
  Rpc.make(MOORAGE_PRODUCTS_WS_METHODS.moorageProductsList, {
    payload: MoorageProductsListInput,
    success: MoorageProductsList,
    error: readError,
  }),
  Rpc.make(MOORAGE_PRODUCTS_WS_METHODS.moorageProductsSubscribe, {
    payload: MoorageProductsSubscribeInput,
    success: MoorageProductsChange,
    error: readError,
    stream: true,
  }),
  Rpc.make(MOORAGE_PRODUCTS_WS_METHODS.moorageProductsAddProduct, {
    payload: MoorageAddProductInput,
    success: MoorageProduct,
    error: changeError,
  }),
  Rpc.make(MOORAGE_PRODUCTS_WS_METHODS.moorageProductsChangeProduct, {
    payload: MoorageChangeProductInput,
    success: MoorageProduct,
    error: changeError,
  }),
  Rpc.make(MOORAGE_PRODUCTS_WS_METHODS.moorageProductsRemoveProduct, {
    payload: MoorageRemoveInput,
    error: changeError,
  }),
  Rpc.make(MOORAGE_PRODUCTS_WS_METHODS.moorageProductsAddProject, {
    payload: MoorageAddProjectInput,
    success: MoorageProject,
    error: changeError,
  }),
  Rpc.make(MOORAGE_PRODUCTS_WS_METHODS.moorageProductsChangeProject, {
    payload: MoorageChangeProjectInput,
    success: MoorageProject,
    error: changeError,
  }),
  Rpc.make(MOORAGE_PRODUCTS_WS_METHODS.moorageProductsRemoveProject, {
    payload: MoorageRemoveInput,
    error: changeError,
  }),
  /** Answers with the computer's default, which is an earlier one when it had one. */
  Rpc.make(MOORAGE_PRODUCTS_WS_METHODS.moorageProductsClaimDefaultCheckout, {
    payload: MoorageClaimDefaultCheckoutInput,
    /** Null when the computer has no default, as the person chose or the checkout was forgotten. */
    success: Schema.NullOr(MoorageDefaultCheckout),
    error: changeError,
  }),
  Rpc.make(MOORAGE_PRODUCTS_WS_METHODS.moorageProductsChooseDefaultCheckout, {
    payload: MoorageChooseDefaultCheckoutInput,
    success: MoorageDefaultCheckout,
    error: changeError,
  }),
  /** Also takes it off as its computer's default, leaving that computer with none. */
  Rpc.make(MOORAGE_PRODUCTS_WS_METHODS.moorageProductsForgetCheckout, {
    payload: MoorageCheckoutInput,
    error: changeError,
  }),
  Rpc.make(MOORAGE_PRODUCTS_WS_METHODS.moorageProductsBringBackCheckout, {
    payload: MoorageCheckoutInput,
    error: changeError,
  }),
] as const;
