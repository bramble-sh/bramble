// The address Monero mailbox orders are paid to, shown on the account page once the buyer has a
// price: the wallet's main address. One for every order: the buyer emails the transaction ID, which
// the owner finds in the wallet on this address. Donations have a subaddress of their own, on the
// donate page, so the two are told apart. Its QR code is public/account/monero-orders.svg (under
// /account, which the router sends to this site), made once from `monero:<address>` with uqr;
// remake it if this changes.

export const MONERO_ORDERS_ADDRESS =
	"46SBW5f2d54PVK39AUFCLxBFAqZudGzA13rAj2zgKXzbC5PPPD3bXR8K29Wq46N7cc1ur7Dusr3tGHXvXxqpyR4dLFhYhFf";
