import { ProviderInstanceIcon } from "../../components/chat/ProviderInstanceIcon";
import { AccountName } from "./AccountName";
import { DelegateRoom } from "./DelegateRoom";
import type { DelegateMenuItem } from "./useDelegateMenuItems";

/** A narrow screen has no room for the account beside the effort, so it goes on a line below. */
export const DELEGATE_ROW = {
  root: "max-sm:flex-wrap max-sm:gap-y-0",
  label: "max-w-[70%] max-sm:max-w-none max-sm:flex-1",
  description: "sm:min-w-20 max-sm:order-last max-sm:basis-full",
};

export function DelegateItemIcon({ item }: { readonly item: DelegateMenuItem }) {
  const { target } = item;
  return (
    <ProviderInstanceIcon
      driverKind={target.driverKind}
      displayName={target.providerName}
      acpRegistryAgentId={target.acpRegistryAgentId}
      acpRegistryIconUrl={target.acpRegistryIconUrl}
      className="size-4 shrink-0"
      iconClassName="size-4"
    />
  );
}

/** The account, and after it the note, which gives way first. */
export function DelegateItemDescription({ item }: { readonly item: DelegateMenuItem }) {
  const { accountName } = item.target;
  if (accountName === null) return item.description;
  return (
    <span className="flex min-w-0">
      <AccountName name={accountName} showTitle={false} />
      {item.note ? (
        <span className="min-w-0 shrink-[99999] truncate">{`\u00a0· ${item.note}`}</span>
      ) : null}
    </span>
  );
}

export function DelegateItemRoom({ item }: { readonly item: DelegateMenuItem }) {
  return <DelegateRoom target={item.target} now={item.now} />;
}
