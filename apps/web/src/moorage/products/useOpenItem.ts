import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";

import type { ProjectSearch } from "./projectSearch";

/**
 * The page's open item or artifact. The address holds its number, so a link, Back and a reload all
 * find it.
 */
export function useOpenItem(slug: string, address: ProjectSearch, field: "item" | "artifact") {
  const navigate = useNavigate();
  const router = useRouter();
  const from = useLocation({ select: ({ state }) => state.moorageItemFrom });
  const go = (
    number: number | undefined,
    how: { replace: boolean; depth: number | undefined; from?: number | undefined },
    also: ProjectSearch = {},
  ) =>
    void navigate({
      to: "/products/$projectSlug",
      params: { projectSlug: slug },
      search: { ...address, ...also, [field]: number },
      replace: how.replace,
      state: {
        ...(how.depth === undefined ? {} : { moorageItemDepth: how.depth }),
        ...(how.from === undefined ? {} : { moorageItemFrom: how.from }),
      },
    });
  const depth = () => router.state.location.state.moorageItemDepth;
  const isOpen = address[field] !== undefined;
  return {
    /** From the list. It takes the place of the open item, so Back goes to the list. */
    choose: (row: { readonly number: number }, also?: ProjectSearch) =>
      go(row.number, { replace: isOpen, depth: isOpen ? depth() : 1 }, also),
    /** From within an item, where Back returns to that item. */
    follow: (row: { readonly number: number }) => {
      const steps = depth();
      go(row.number, {
        replace: false,
        depth: steps === undefined ? undefined : steps + 1,
        from: address[field],
      });
    },
    /** The number of the item followed to get here, and the way back to it. */
    from,
    back: () => router.history.back(),
    close: () => {
      const steps = depth();
      // Opened from this page: going back keeps a later Back from opening it again.
      if (steps !== undefined) router.history.go(-steps);
      else go(undefined, { replace: true, depth: undefined });
    },
  };
}
