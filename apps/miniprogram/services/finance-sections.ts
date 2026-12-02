import { hasCapability, type AuthorityProjection, type Capability } from "./authority";
import type { CommerceOrderRuntimeStatus } from "./orders";

export type FinanceSection = "refund" | "fulfillment" | "settlement" | "cycles" | "issues" | "bills";
const sections: Array<[FinanceSection, string, Capability]> = [
  ["refund", "退款申请", "commerce.refund.approve"],
  ["fulfillment", "履约核验", "commerce.fulfillment.manage"],
  ["settlement", "结算意向", "commission.settlement.approve"],
  ["cycles", "结算候选", "commission.settlement.approve"],
  ["issues", "异常任务", "commerce.money.reconcile"],
  ["bills", "交易账单", "commerce.money.reconcile"]
];

export function financeSections(authority: AuthorityProjection | null, status: CommerceOrderRuntimeStatus | null) {
  return sections.filter(([id,,capability]) =>
    hasCapability(authority, capability)
    && (status?.scope !== "formal_commerce" || id !== "fulfillment")
    && (!status || status.isolatedTransferAvailable || (id !== "settlement" && id !== "cycles"))
  ).map(([id,label]) => ({id,label}));
}
