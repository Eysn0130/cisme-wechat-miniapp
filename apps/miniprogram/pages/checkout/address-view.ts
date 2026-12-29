import type { CheckoutAddress } from "../../services/orders";

/** Keep the underlying address book intact. Checkout submits the address ID and version only. */
export function checkoutAddressView({phone, ...address}: CheckoutAddress) {
  const digits = (phone || "").replace(/\D/g, "").replace(/^86(?=1\d{10}$)/, "");
  const phoneLabel = /^1\d{10}$/.test(digits)
    ? digits.slice(0, 3) + "****" + digits.slice(-4)
    : digits.length > 4 ? "****" + digits.slice(-4) : "";
  return {...address, phoneLabel};
}
